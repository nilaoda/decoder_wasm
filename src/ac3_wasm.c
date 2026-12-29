#define _GNU_SOURCE
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten/emscripten.h>

#include "libavcodec/avcodec.h"
#include "libavutil/error.h"
#include "libavutil/frame.h"
#include "libavutil/log.h"

/*
 * Small C bridge around FFmpeg's floating-point audio decoders.
 *
 * The JavaScript side writes one access unit into the handle's input buffer,
 * calls ac3w_decode(), and reads interleaved float32 PCM from ac3w_output().
 * Each decoder handle owns all FFmpeg state, so separate Web Workers can each
 * load their own WASM instance without sharing mutable state.
 */

typedef struct Ac3WasmDecoder {
    AVCodecContext *ctx;
    AVFrame *frame;
    AVPacket *pkt;

    uint8_t *input;
    int input_capacity;

    float *output;
    int output_capacity;

    int channels;
    int sample_rate;
    int samples;
    int flushing;
} Ac3WasmDecoder;

static void free_decoder(Ac3WasmDecoder *decoder)
{
    if (!decoder) {
        return;
    }
    av_frame_free(&decoder->frame);
    av_packet_free(&decoder->pkt);
    avcodec_free_context(&decoder->ctx);
    free(decoder->input);
    free(decoder->output);
    free(decoder);
}

static int copy_frame_to_output(Ac3WasmDecoder *decoder)
{
    AVFrame *frame = decoder->frame;
    int channels = frame->ch_layout.nb_channels;
    int samples = frame->nb_samples;
    int total;

    if (channels <= 0 || samples <= 0) {
        return AVERROR(EINVAL);
    }
    if (frame->format != AV_SAMPLE_FMT_FLTP && frame->format != AV_SAMPLE_FMT_FLT) {
        return AVERROR(EINVAL);
    }

    total = channels * samples;
    if (total > decoder->output_capacity) {
        float *resized = realloc(decoder->output, (size_t)total * sizeof(float));
        if (!resized) {
            return AVERROR(ENOMEM);
        }
        decoder->output = resized;
        decoder->output_capacity = total;
    }

    if (frame->format == AV_SAMPLE_FMT_FLTP) {
        for (int ch = 0; ch < channels; ch++) {
            const float *src = (const float *)frame->extended_data[ch];
            for (int i = 0; i < samples; i++) {
                decoder->output[i * channels + ch] = src[i];
            }
        }
    } else {
        memcpy(decoder->output, frame->data[0], (size_t)total * sizeof(float));
    }

    decoder->channels = channels;
    decoder->sample_rate = frame->sample_rate;
    decoder->samples = samples;
    return samples;
}

static int receive_frame(Ac3WasmDecoder *decoder)
{
    int ret = avcodec_receive_frame(decoder->ctx, decoder->frame);
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) {
        return 0;
    }
    if (ret < 0) {
        return ret;
    }

    int samples = copy_frame_to_output(decoder);
    av_frame_unref(decoder->frame);
    return samples;
}

EMSCRIPTEN_KEEPALIVE Ac3WasmDecoder *ac3w_create(int kind)
{
    // Shared ABI across the three builds. EAC3 also decodes legacy AC3.
    static const char *const names[] = {
        "eac3", "aac", "aac_latm", "mp1float", "mp2float", "mp3float"
    };
    if (kind < 0 || (size_t)kind >= sizeof(names) / sizeof(names[0])) {
        return NULL;
    }
    const AVCodec *codec = avcodec_find_decoder_by_name(names[kind]);
    Ac3WasmDecoder *decoder;

    av_log_set_level(AV_LOG_ERROR);

    if (!codec) {
        return NULL;
    }

    decoder = calloc(1, sizeof(*decoder));
    if (!decoder) {
        return NULL;
    }

    decoder->ctx = avcodec_alloc_context3(codec);
    decoder->frame = av_frame_alloc();
    decoder->pkt = av_packet_alloc();
    if (!decoder->ctx || !decoder->frame || !decoder->pkt) {
        free_decoder(decoder);
        return NULL;
    }

    /* One decode context per handle; callers spread work across worker modules. */
    decoder->ctx->thread_count = 1;
    decoder->ctx->thread_type = 0;
    decoder->ctx->request_sample_fmt = AV_SAMPLE_FMT_FLTP;

    if (avcodec_open2(decoder->ctx, codec, NULL) < 0) {
        free_decoder(decoder);
        return NULL;
    }

    return decoder;
}

EMSCRIPTEN_KEEPALIVE void ac3w_destroy(Ac3WasmDecoder *decoder)
{
    free_decoder(decoder);
}

EMSCRIPTEN_KEEPALIVE uint8_t *ac3w_input(Ac3WasmDecoder *decoder, int size)
{
    if (!decoder || size <= 0) {
        return NULL;
    }
    if (size > decoder->input_capacity) {
        uint8_t *resized = realloc(decoder->input, (size_t)size + AV_INPUT_BUFFER_PADDING_SIZE);
        if (!resized) {
            return NULL;
        }
        decoder->input = resized;
        decoder->input_capacity = size;
    }
    memset(decoder->input + size, 0, AV_INPUT_BUFFER_PADDING_SIZE);
    return decoder->input;
}

EMSCRIPTEN_KEEPALIVE int ac3w_decode(Ac3WasmDecoder *decoder, int size, double pts)
{
    int ret;

    if (!decoder || size <= 0 || size > decoder->input_capacity) {
        return AVERROR(EINVAL);
    }

    decoder->samples = 0;
    decoder->flushing = 0;

    decoder->pkt->data = decoder->input;
    decoder->pkt->size = size;
    decoder->pkt->pts = (int64_t)pts;
    decoder->pkt->dts = (int64_t)pts;
    decoder->pkt->flags = 0;

    ret = avcodec_send_packet(decoder->ctx, decoder->pkt);
    decoder->pkt->data = NULL;
    decoder->pkt->size = 0;
    if (ret < 0) {
        return ret;
    }

    return receive_frame(decoder);
}

EMSCRIPTEN_KEEPALIVE int ac3w_flush(Ac3WasmDecoder *decoder)
{
    if (!decoder) {
        return AVERROR(EINVAL);
    }

    if (!decoder->flushing) {
        int ret = avcodec_send_packet(decoder->ctx, NULL);
        if (ret < 0 && ret != AVERROR_EOF) {
            return ret;
        }
        decoder->flushing = 1;
    }

    int samples = receive_frame(decoder);
    if (samples <= 0) {
        decoder->flushing = 0;
    }
    return samples;
}

EMSCRIPTEN_KEEPALIVE const float *ac3w_output(Ac3WasmDecoder *decoder)
{
    return decoder ? decoder->output : NULL;
}

EMSCRIPTEN_KEEPALIVE int ac3w_channels(Ac3WasmDecoder *decoder)
{
    return decoder ? decoder->channels : 0;
}

EMSCRIPTEN_KEEPALIVE int ac3w_sample_rate(Ac3WasmDecoder *decoder)
{
    return decoder ? decoder->sample_rate : 0;
}

EMSCRIPTEN_KEEPALIVE int ac3w_samples(Ac3WasmDecoder *decoder)
{
    return decoder ? decoder->samples : 0;
}

EMSCRIPTEN_KEEPALIVE const char *ac3w_error_text(int error_code)
{
    static char buffer[128];
    av_strerror(error_code, buffer, sizeof(buffer));
    return buffer;
}
