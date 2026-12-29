#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <emscripten/emscripten.h>

#include "davs2.h"

typedef struct Avs2WasmDecoder {
    void *decoder;
    davs2_seq_info_t seq;
    davs2_picture_t pic;
    int has_pic;

    uint8_t *input;
    int input_capacity;

    int width;
    int height;
    int bit_depth;
    int bytes_per_sample;
} Avs2WasmDecoder;

extern "C" {

extern void avs2_refresh_memory(void);

#ifdef __EMSCRIPTEN_PTHREADS__
EMSCRIPTEN_KEEPALIVE Avs2WasmDecoder *avs2w_create(int threads)
#else
EMSCRIPTEN_KEEPALIVE Avs2WasmDecoder *avs2w_create(int threads, int skip_non_reference)
#endif
{
    Avs2WasmDecoder *d = (Avs2WasmDecoder *)calloc(1, sizeof(*d));
    davs2_param_t param;
    if (!d) return NULL;
    memset(&param, 0, sizeof(param));
    param.threads = threads > 0 ? threads : 1;
    param.info_level = 3; /* errors only */
    param.disable_avx = 0;
#ifndef __EMSCRIPTEN_PTHREADS__
    param.skip_non_reference = skip_non_reference;
#endif
    d->decoder = davs2_decoder_open(&param);
    if (!d->decoder) {
        free(d);
        return NULL;
    }
    return d;
}

EMSCRIPTEN_KEEPALIVE void avs2w_destroy(Avs2WasmDecoder *d)
{
    if (!d) return;
    if (d->has_pic && d->decoder) {
        davs2_decoder_frame_unref(d->decoder, &d->pic);
        d->has_pic = 0;
    }
    if (d->decoder) {
        davs2_decoder_close(d->decoder);
    }
    free(d->input);
    free(d);
}

EMSCRIPTEN_KEEPALIVE uint8_t *avs2w_input(Avs2WasmDecoder *d, int size)
{
    if (!d || size <= 0) return NULL;
    if (size > d->input_capacity) {
        uint8_t *p = (uint8_t *)realloc(d->input, (size_t)size);
        if (!p) return NULL;
        d->input = p;
        d->input_capacity = size;
    }
    return d->input;
}

EMSCRIPTEN_KEEPALIVE int avs2w_send(Avs2WasmDecoder *d, int size, double pts)
{
    davs2_packet_t packet;
    int ret;
    if (!d || size <= 0 || size > d->input_capacity) return -1;
    if (d->has_pic) return -2;
    memset(&packet, 0, sizeof(packet));
    packet.data = d->input;
    packet.len = size;
    packet.pts = (int64_t)pts;
    packet.dts = (int64_t)pts;
    ret = davs2_decoder_send_packet(d->decoder, &packet);
    return ret == DAVS2_ERROR ? -1 : 0;
}

EMSCRIPTEN_KEEPALIVE int avs2w_receive(Avs2WasmDecoder *d)
{
    if (!d) return -1;
    if (d->has_pic) return -2;
    for (;;) {
        int ret = davs2_decoder_recv_frame(d->decoder, &d->seq, &d->pic);
        if (ret == DAVS2_GOT_HEADER) {
            d->width = (int)d->seq.width;
            d->height = (int)d->seq.height;
            d->bit_depth = (int)d->seq.output_bit_depth;
            continue;
        }
        if (ret == DAVS2_GOT_FRAME) {
            d->has_pic = 1;
            d->width = (int)d->seq.width;
            d->height = (int)d->seq.height;
            d->bit_depth = d->pic.bit_depth;
            d->bytes_per_sample = d->pic.bytes_per_sample;
            return 1;
        }
        if (ret == DAVS2_DEFAULT) return 0;
        return -1;
    }
}

EMSCRIPTEN_KEEPALIVE int avs2w_flush(Avs2WasmDecoder *d)
{
    if (!d) return -1;
    if (d->has_pic) return -2;
    for (;;) {
        int ret = davs2_decoder_flush(d->decoder, &d->seq, &d->pic);
        if (ret == DAVS2_GOT_HEADER) {
            d->width = (int)d->seq.width;
            d->height = (int)d->seq.height;
            d->bit_depth = (int)d->seq.output_bit_depth;
            continue;
        }
        if (ret == DAVS2_GOT_FRAME) {
            d->has_pic = 1;
            d->width = (int)d->seq.width;
            d->height = (int)d->seq.height;
            d->bit_depth = d->pic.bit_depth;
            d->bytes_per_sample = d->pic.bytes_per_sample;
            return 1;
        }
        return 0;
    }
}

EMSCRIPTEN_KEEPALIVE void avs2w_release(Avs2WasmDecoder *d)
{
    if (d && d->has_pic) {
        davs2_decoder_frame_unref(d->decoder, &d->pic);
        d->has_pic = 0;
    }
}

EMSCRIPTEN_KEEPALIVE uint8_t *avs2w_plane(Avs2WasmDecoder *d, int plane) { return (d && plane >= 0 && plane < 3) ? d->pic.planes[plane] : NULL; }
EMSCRIPTEN_KEEPALIVE int avs2w_width(Avs2WasmDecoder *d) { return d ? d->width : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_height(Avs2WasmDecoder *d) { return d ? d->height : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_plane_width(Avs2WasmDecoder *d, int plane) { return (d && plane >= 0 && plane < 3) ? d->pic.widths[plane] : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_plane_height(Avs2WasmDecoder *d, int plane) { return (d && plane >= 0 && plane < 3) ? d->pic.lines[plane] : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_stride(Avs2WasmDecoder *d, int plane) { return (d && plane >= 0 && plane < 3) ? d->pic.strides[plane] : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_bit_depth(Avs2WasmDecoder *d) { return d ? d->bit_depth : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_bytes_per_sample(Avs2WasmDecoder *d) { return d ? d->bytes_per_sample : 0; }
EMSCRIPTEN_KEEPALIVE double avs2w_pts(Avs2WasmDecoder *d) { return d ? (double)d->pic.pts : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_pic_type(Avs2WasmDecoder *d) { return d ? d->pic.type : -1; }
EMSCRIPTEN_KEEPALIVE int avs2w_colour_description(Avs2WasmDecoder *d) { return d ? (int)d->seq.colour_description : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_colour_primaries(Avs2WasmDecoder *d) { return d ? (int)d->seq.colour_primaries : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_transfer_characteristics(Avs2WasmDecoder *d) { return d ? (int)d->seq.transfer_characteristics : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_matrix_coefficients(Avs2WasmDecoder *d) { return d ? (int)d->seq.matrix_coefficients : 0; }
EMSCRIPTEN_KEEPALIVE int avs2w_sample_range(Avs2WasmDecoder *d) { return d ? (int)d->seq.sample_range : 0; }

EMSCRIPTEN_KEEPALIVE void avs2w_refresh(void) { avs2_refresh_memory(); }

} // extern "C"
