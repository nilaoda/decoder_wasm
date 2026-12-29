#define _GNU_SOURCE
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten/emscripten.h>

#include "libavcodec/avcodec.h"
#include "libavutil/channel_layout.h"
#include "libavutil/error.h"
#include "libavutil/frame.h"
#include "libavutil/log.h"
#include "libavutil/samplefmt.h"

/*
 * Small C bridge around FFmpeg's native AAC-LC encoder.
 *
 * The JavaScript side writes planar float32 PCM (channel-major, up to
 * `frame_size` samples per channel) into aacw_input(), calls aacw_encode(),
 * and drains complete ADTS frames with aacw_receive() / aacw_flush().
 * ADTS framing is generated here so the output can be remuxed directly into
 * MPEG-TS without building FFmpeg's muxer.
 */

typedef struct AacWasmEncoder {
    AVCodecContext *ctx;
    AVFrame *frame;
    AVPacket *pkt;

    float *input;
    int input_capacity;
    int input_samples;

    uint8_t *output;
    int output_capacity;
    int output_size;

    int sample_rate;
    int channels;
    int frame_size;
    int64_t next_pts;
    int flushing;
} AacWasmEncoder;

static const int aac_sample_rates[] = {
    96000, 88200, 64000, 48000, 44100, 32000,
    24000, 22050, 16000, 12000, 11025, 8000, 7350,
};

static int aac_frequency_index(int sample_rate)
{
    for (int i = 0; i < (int)(sizeof(aac_sample_rates) / sizeof(aac_sample_rates[0])); i++) {
        if (aac_sample_rates[i] == sample_rate) {
            return i;
        }
    }
    return -1;
}

static void free_encoder(AacWasmEncoder *encoder)
{
    if (!encoder) {
        return;
    }
    av_frame_free(&encoder->frame);
    av_packet_free(&encoder->pkt);
    avcodec_free_context(&encoder->ctx);
    free(encoder->input);
    free(encoder->output);
    free(encoder);
}

static int ensure_output(AacWasmEncoder *encoder, int size)
{
    if (size <= encoder->output_capacity) {
        return 0;
    }
    uint8_t *resized = realloc(encoder->output, (size_t)size);
    if (!resized) {
        return AVERROR(ENOMEM);
    }
    encoder->output = resized;
    encoder->output_capacity = size;
    return 0;
}

EMSCRIPTEN_KEEPALIVE AacWasmEncoder *aacw_create(int sample_rate, int channels, int bitrate)
{
    const AVCodec *codec = avcodec_find_encoder(AV_CODEC_ID_AAC);
    AacWasmEncoder *encoder;

    av_log_set_level(AV_LOG_ERROR);

    if (!codec || channels < 1 || channels > 2) {
        return NULL;
    }
    if (aac_frequency_index(sample_rate) < 0) {
        return NULL;
    }

    encoder = calloc(1, sizeof(*encoder));
    if (!encoder) {
        return NULL;
    }

    encoder->ctx = avcodec_alloc_context3(codec);
    encoder->frame = av_frame_alloc();
    encoder->pkt = av_packet_alloc();
    if (!encoder->ctx || !encoder->frame || !encoder->pkt) {
        free_encoder(encoder);
        return NULL;
    }

    encoder->sample_rate = sample_rate;
    encoder->channels = channels;
    encoder->ctx->sample_rate = sample_rate;
    encoder->ctx->bit_rate = bitrate > 0 ? bitrate : 192000;
    encoder->ctx->sample_fmt = AV_SAMPLE_FMT_FLTP;
    encoder->ctx->profile = AV_PROFILE_AAC_LOW;
    encoder->ctx->thread_count = 1;
    av_channel_layout_default(&encoder->ctx->ch_layout, channels);

    if (avcodec_open2(encoder->ctx, codec, NULL) < 0) {
        free_encoder(encoder);
        return NULL;
    }

    encoder->frame_size = encoder->ctx->frame_size;
    if (encoder->frame_size <= 0) {
        encoder->frame_size = 1024;
    }

    encoder->frame->format = encoder->ctx->sample_fmt;
    encoder->frame->sample_rate = sample_rate;
    encoder->frame->nb_samples = encoder->frame_size;
    if (av_channel_layout_copy(&encoder->frame->ch_layout, &encoder->ctx->ch_layout) < 0 ||
        av_frame_get_buffer(encoder->frame, 0) < 0) {
        free_encoder(encoder);
        return NULL;
    }

    return encoder;
}

EMSCRIPTEN_KEEPALIVE void aacw_destroy(AacWasmEncoder *encoder)
{
    free_encoder(encoder);
}

EMSCRIPTEN_KEEPALIVE int aacw_frame_size(AacWasmEncoder *encoder)
{
    return encoder ? encoder->frame_size : 0;
}

EMSCRIPTEN_KEEPALIVE int aacw_sample_rate(AacWasmEncoder *encoder)
{
    return encoder ? encoder->sample_rate : 0;
}

EMSCRIPTEN_KEEPALIVE int aacw_channels(AacWasmEncoder *encoder)
{
    return encoder ? encoder->channels : 0;
}

EMSCRIPTEN_KEEPALIVE float *aacw_input(AacWasmEncoder *encoder, int samples)
{
    int needed;

    if (!encoder || samples <= 0 || samples > encoder->frame_size) {
        return NULL;
    }
    needed = samples * encoder->channels;
    if (needed > encoder->input_capacity) {
        float *resized = realloc(encoder->input, (size_t)needed * sizeof(float));
        if (!resized) {
            return NULL;
        }
        encoder->input = resized;
        encoder->input_capacity = needed;
    }
    encoder->input_samples = samples;
    return encoder->input;
}

EMSCRIPTEN_KEEPALIVE int aacw_encode(AacWasmEncoder *encoder, int samples)
{
    int ret;

    if (!encoder || encoder->flushing || samples <= 0 || samples > encoder->frame_size ||
        !encoder->input || (samples != encoder->input_samples)) {
        return AVERROR(EINVAL);
    }

    if (av_frame_make_writable(encoder->frame) < 0) {
        return AVERROR(ENOMEM);
    }

    for (int ch = 0; ch < encoder->channels; ch++) {
        float *dst = (float *)encoder->frame->extended_data[ch];
        const float *src = encoder->input + (size_t)ch * samples;
        memcpy(dst, src, (size_t)samples * sizeof(float));
        if (samples < encoder->frame_size) {
            memset(dst + samples, 0, (size_t)(encoder->frame_size - samples) * sizeof(float));
        }
    }
    encoder->frame->nb_samples = encoder->frame_size;
    encoder->frame->pts = encoder->next_pts;
    encoder->next_pts += encoder->frame_size;

    ret = avcodec_send_frame(encoder->ctx, encoder->frame);
    if (ret < 0) {
        return ret;
    }
    return 0;
}

EMSCRIPTEN_KEEPALIVE int aacw_flush(AacWasmEncoder *encoder)
{
    int ret;

    if (!encoder) {
        return AVERROR(EINVAL);
    }
    if (encoder->flushing) {
        return 0;
    }
    encoder->flushing = 1;
    ret = avcodec_send_frame(encoder->ctx, NULL);
    if (ret < 0 && ret != AVERROR_EOF) {
        return ret;
    }
    return 0;
}

static int build_adts_frame(AacWasmEncoder *encoder, const AVPacket *pkt)
{
    int freq_index = aac_frequency_index(encoder->sample_rate);
    int channels = encoder->channels;
    int frame_length = pkt->size + 7;
    int ret;

    if (freq_index < 0 || channels < 1 || channels > 7 || frame_length > 0x1fff) {
        return AVERROR(EINVAL);
    }
    ret = ensure_output(encoder, frame_length);
    if (ret < 0) {
        return ret;
    }

    uint8_t *out = encoder->output;
    /* ADTS header: MPEG-4, layer 0, no CRC, AAC-LC profile (1). */
    out[0] = 0xff;
    out[1] = 0xf9;
    out[2] = (uint8_t)((1 << 6) | (freq_index << 2) | ((channels >> 2) & 0x01));
    out[3] = (uint8_t)(((channels & 0x03) << 6) | ((frame_length >> 11) & 0x03));
    out[4] = (uint8_t)((frame_length >> 3) & 0xff);
    out[5] = (uint8_t)(((frame_length & 0x07) << 5) | 0x1f);
    out[6] = 0xfc;

    memcpy(out + 7, pkt->data, (size_t)pkt->size);
    encoder->output_size = frame_length;
    return 0;
}

EMSCRIPTEN_KEEPALIVE int aacw_receive(AacWasmEncoder *encoder)
{
    int ret;

    if (!encoder) {
        return AVERROR(EINVAL);
    }
    encoder->output_size = 0;

    ret = avcodec_receive_packet(encoder->ctx, encoder->pkt);
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) {
        return 0;
    }
    if (ret < 0) {
        return ret;
    }

    ret = build_adts_frame(encoder, encoder->pkt);
    av_packet_unref(encoder->pkt);
    if (ret < 0) {
        return ret;
    }
    return 1;
}

EMSCRIPTEN_KEEPALIVE const uint8_t *aacw_output(AacWasmEncoder *encoder)
{
    return encoder ? encoder->output : NULL;
}

EMSCRIPTEN_KEEPALIVE int aacw_output_size(AacWasmEncoder *encoder)
{
    return encoder ? encoder->output_size : 0;
}

EMSCRIPTEN_KEEPALIVE const char *aacw_error_text(int error_code)
{
    static char buffer[128];
    av_strerror(error_code, buffer, sizeof(buffer));
    return buffer;
}
