#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten/emscripten.h>

#include "libavcodec/avcodec.h"
#include "libavutil/error.h"
#include "libavutil/frame.h"
#include "libavutil/log.h"
#include "libavutil/pixfmt.h"

typedef struct AvsWasmDecoder {
    AVCodecContext *ctx;
    AVFrame *frame;
    AVPacket *pkt;

    uint8_t *input;
    int input_capacity;

    uint8_t *output;
    int output_capacity;
    int width;
    int height;
    int got_frame;
    int interlaced;
    int top_field_first;
    int repeat_pict;
    double pts;
} AvsWasmDecoder;

static void avs_free(AvsWasmDecoder *d)
{
    if (!d) return;
    av_frame_free(&d->frame);
    av_packet_free(&d->pkt);
    avcodec_free_context(&d->ctx);
    free(d->input);
    free(d->output);
    free(d);
}

EMSCRIPTEN_KEEPALIVE AvsWasmDecoder *avsw_create(void)
{
    const AVCodec *codec;
    AvsWasmDecoder *d;

    av_log_set_level(AV_LOG_ERROR);
    codec = avcodec_find_decoder(AV_CODEC_ID_CAVS);
    if (!codec) return NULL;

    d = calloc(1, sizeof(*d));
    if (!d) return NULL;
    d->ctx = avcodec_alloc_context3(codec);
    d->frame = av_frame_alloc();
    d->pkt = av_packet_alloc();
    if (!d->ctx || !d->frame || !d->pkt) {
        avs_free(d);
        return NULL;
    }
    d->ctx->thread_count = 1;
    d->ctx->thread_type = 0;
    if (avcodec_open2(d->ctx, codec, NULL) < 0) {
        avs_free(d);
        return NULL;
    }
    return d;
}

EMSCRIPTEN_KEEPALIVE void avsw_destroy(AvsWasmDecoder *d)
{
    avs_free(d);
}

EMSCRIPTEN_KEEPALIVE uint8_t *avsw_input(AvsWasmDecoder *d, int size)
{
    if (!d || size <= 0) return NULL;
    if (size > d->input_capacity) {
        uint8_t *p = realloc(d->input, (size_t)size);
        if (!p) return NULL;
        d->input = p;
        d->input_capacity = size;
    }
    return d->input;
}

EMSCRIPTEN_KEEPALIVE int avsw_send(AvsWasmDecoder *d, int size, double pts)
{
    int ret;
    if (!d) return AVERROR(EINVAL);
    if (size == 0) {
        ret = avcodec_send_packet(d->ctx, NULL);
        return ret == AVERROR_EOF ? 0 : ret;
    }
    if (size < 0 || size > d->input_capacity) return AVERROR(EINVAL);
    d->pkt->data = d->input;
    d->pkt->size = size;
    d->pkt->pts = (int64_t)pts;
    d->pkt->dts = (int64_t)pts;
    d->pkt->flags = 0;
    ret = avcodec_send_packet(d->ctx, d->pkt);
    d->pkt->data = NULL;
    d->pkt->size = 0;
    return ret;
}

static int copy_yuv420p(AvsWasmDecoder *d)
{
    AVFrame *f = d->frame;
    int width = f->width;
    int height = f->height;
    int y_size = width * height;
    int uv_size = (width / 2) * (height / 2);
    int total = y_size + uv_size * 2;
    uint8_t *dst;

    if (f->format != AV_PIX_FMT_YUV420P) return AVERROR(EINVAL);
    if (total > d->output_capacity) {
        uint8_t *p = realloc(d->output, (size_t)total);
        if (!p) return AVERROR(ENOMEM);
        d->output = p;
        d->output_capacity = total;
    }
    dst = d->output;
    for (int y = 0; y < height; y++) {
        memcpy(dst, f->data[0] + (size_t)y * f->linesize[0], (size_t)width);
        dst += width;
    }
    for (int y = 0; y < height / 2; y++) {
        memcpy(dst, f->data[1] + (size_t)y * f->linesize[1], (size_t)width / 2);
        dst += width / 2;
    }
    for (int y = 0; y < height / 2; y++) {
        memcpy(dst, f->data[2] + (size_t)y * f->linesize[2], (size_t)width / 2);
        dst += width / 2;
    }
    d->width = width;
    d->height = height;
    return 0;
}

EMSCRIPTEN_KEEPALIVE int avsw_receive(AvsWasmDecoder *d)
{
    int ret;
    if (!d) return AVERROR(EINVAL);
    d->got_frame = 0;
    ret = avcodec_receive_frame(d->ctx, d->frame);
    if (ret == AVERROR(EAGAIN) || ret == AVERROR_EOF) return 0;
    if (ret < 0) return ret;
    d->interlaced = (d->frame->flags & AV_FRAME_FLAG_INTERLACED) != 0;
    d->top_field_first = (d->frame->flags & AV_FRAME_FLAG_TOP_FIELD_FIRST) != 0;
    d->repeat_pict = d->frame->repeat_pict;
    d->pts = (double)d->frame->pts;
    ret = copy_yuv420p(d);
    av_frame_unref(d->frame);
    if (ret < 0) return ret;
    d->got_frame = 1;
    return 1;
}

EMSCRIPTEN_KEEPALIVE const uint8_t *avsw_output(AvsWasmDecoder *d) { return d ? d->output : NULL; }
EMSCRIPTEN_KEEPALIVE int avsw_width(AvsWasmDecoder *d) { return d ? d->width : 0; }
EMSCRIPTEN_KEEPALIVE int avsw_height(AvsWasmDecoder *d) { return d ? d->height : 0; }
EMSCRIPTEN_KEEPALIVE int avsw_interlaced(AvsWasmDecoder *d) { return d ? d->interlaced : 0; }
EMSCRIPTEN_KEEPALIVE int avsw_top_field_first(AvsWasmDecoder *d) { return d ? d->top_field_first : 0; }
EMSCRIPTEN_KEEPALIVE int avsw_repeat_pict(AvsWasmDecoder *d) { return d ? d->repeat_pict : 0; }
EMSCRIPTEN_KEEPALIVE double avsw_pts(AvsWasmDecoder *d) { return d ? d->pts : -1.0; }
EMSCRIPTEN_KEEPALIVE const char *avsw_error_text(int error_code)
{
    static char buffer[128];
    av_strerror(error_code, buffer, sizeof(buffer));
    return buffer;
}
