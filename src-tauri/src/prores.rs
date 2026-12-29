//! Apple ProRes 4444 frames with an alpha channel (`ap4h` in QuickTime files). Video editors read
//! them as they are, unlike VP9 with alpha. The bitstream is described in SMPTE RDD 36.

use rayon::prelude::*;

/// Side of a macroblock; a slice is one macroblock high
const MB: usize = 16;
/// Macroblocks in a slice, as a power of two. The end of a row is cut into smaller slices.
const LOG2_SLICE_MBS: u32 = 3;
const MAX_SLICE_PIXELS: usize = (MB << LOG2_SLICE_MBS) * MB;
const FRAME_HEADER_SIZE: u16 = 148;
const PICTURE_HEADER_SIZE: usize = 8;
const SLICE_HEADER_SIZE: usize = 8;

/// BT.709 in the numbering of the frame header
const BT709: u8 = 1;
const ALPHA_16_BIT: u8 = 2;

/// Steps of the color precision. Slices with a lot of detail get coarser until they fit.
const QUANTIZERS: [u8; 12] = [2, 3, 4, 5, 6, 8, 10, 14, 20, 32, 64, 128];
/// Color data of a macroblock, about as much as other encoders spend at most in this format
const MAX_COLOR_BYTES_PER_MB: usize = 300;

/// Weights of the frequencies, for luma and chroma alike
#[rustfmt::skip]
const MATRIX: [u8; 64] = [
    4, 4, 4, 4, 4, 4, 4, 4,
    4, 4, 4, 4, 4, 4, 4, 4,
    4, 4, 4, 4, 4, 4, 4, 4,
    4, 4, 4, 4, 4, 4, 4, 5,
    4, 4, 4, 4, 4, 4, 5, 5,
    4, 4, 4, 4, 4, 5, 5, 6,
    4, 4, 4, 4, 5, 5, 6, 7,
    4, 4, 4, 5, 5, 6, 7, 7,
];

/// Order of the coefficients in a progressive picture
#[rustfmt::skip]
const SCAN: [u8; 64] = [
     0,  1,  8,  9,  2,  3, 10, 11,
    16, 17, 24, 25, 18, 19, 26, 27,
     4,  5, 12, 20, 13,  6,  7, 14,
    21, 28, 29, 22, 15, 23, 30, 31,
    32, 33, 40, 48, 41, 34, 35, 42,
    49, 56, 57, 50, 43, 36, 37, 44,
    51, 58, 59, 52, 45, 38, 39, 46,
    53, 60, 61, 54, 47, 55, 62, 63,
];

// Codebooks: Rice order << 5 | exponential Golomb order << 2 | longest Rice prefix.
// Each one is chosen by the value before.
const FIRST_DC_CODEBOOK: u8 = 0xb8;
const DC_CODEBOOKS: [u8; 7] = [0x04, 0x28, 0x28, 0x4d, 0x4d, 0x70, 0x70];
const RUN_CODEBOOKS: [u8; 16] = [
    0x06, 0x06, 0x05, 0x05, 0x04, 0x29, 0x29, 0x29, 0x29, 0x28, 0x28, 0x28, 0x28, 0x28, 0x28, 0x4c,
];
const LEVEL_CODEBOOKS: [u8; 10] = [0x04, 0x0a, 0x05, 0x06, 0x04, 0x28, 0x28, 0x28, 0x28, 0x4c];
const FIRST_DC_STATE: u32 = 5;
const FIRST_RUN_STATE: u32 = 4;
const FIRST_LEVEL_STATE: u32 = 2;

fn pick(codebooks: &[u8], state: u32) -> u8 {
    codebooks[(state as usize).min(codebooks.len() - 1)]
}

#[derive(Default)]
struct BitWriter {
    bytes: Vec<u8>,
    pending: u64,
    pending_bits: u32,
}

impl BitWriter {
    fn put(&mut self, value: u32, bits: u32) {
        self.pending = self.pending << bits | u64::from(value);
        self.pending_bits += bits;
        while self.pending_bits >= 8 {
            self.pending_bits -= 8;
            self.bytes.push((self.pending >> self.pending_bits) as u8);
        }
    }

    fn put_code(&mut self, codebook: u8, value: u32) {
        let longest_prefix = u32::from(codebook & 3);
        let golomb_order = u32::from(codebook >> 2 & 7);
        let rice_order = u32::from(codebook >> 5);
        let first_golomb = (longest_prefix + 1) << rice_order;
        if value >= first_golomb {
            let value = value - first_golomb + (1 << golomb_order);
            let exponent = value.ilog2();
            self.put(0, exponent - golomb_order + longest_prefix + 1);
            self.put(value, exponent + 1);
        } else {
            self.put(1, (value >> rice_order) + 1);
            self.put(value & ((1 << rice_order) - 1), rice_order);
        }
    }

    fn finish(mut self) -> Vec<u8> {
        if self.pending_bits > 0 {
            self.put(0, 8 - self.pending_bits);
        }
        self.bytes
    }
}

type Block = [f32; 64];

/// `[frequency][position]` of the orthonormal DCT
fn dct_matrix() -> [[f32; 8]; 8] {
    std::array::from_fn(|u| {
        let scale = if u == 0 { 0.125f64.sqrt() } else { 0.5 };
        std::array::from_fn(|x| {
            let angle = (2 * x + 1) as f64 * u as f64 * std::f64::consts::PI / 16.0;
            (scale * angle.cos()) as f32
        })
    })
}

fn transform(block: &Block, dct: &[[f32; 8]; 8]) -> Block {
    let mut rows = [0f32; 64];
    for y in 0..8 {
        for u in 0..8 {
            rows[y * 8 + u] = (0..8).map(|x| block[y * 8 + x] * dct[u][x]).sum();
        }
    }
    let mut out = [0f32; 64];
    for v in 0..8 {
        for y in 0..8 {
            for u in 0..8 {
                out[v * 8 + u] += rows[y * 8 + u] * dct[v][y];
            }
        }
    }
    out
}

/// One color plane of a slice, `blocks` in file order
fn encode_plane(blocks: &[Block], quantizer: u8) -> Vec<u8> {
    let steps: Block =
        std::array::from_fn(|i| 8.0 / (f32::from(MATRIX[i]) * f32::from(quantizer)));
    let levels: Vec<[i32; 64]> = blocks
        .iter()
        .map(|block| {
            std::array::from_fn(|i| {
                let at = usize::from(SCAN[i]);
                (block[at] * steps[at]).round() as i32
            })
        })
        .collect();
    let mut out = BitWriter::default();

    // Averages of the blocks, each as the change from the block before
    let first = levels[0][0];
    out.put_code(FIRST_DC_CODEBOOK, (first << 1 ^ first >> 31) as u32);
    let mut state = FIRST_DC_STATE;
    let mut was_falling = false;
    for pair in levels.windows(2) {
        let change = pair[1][0] - pair[0][0];
        let is_falling = change < 0;
        let turned = u32::from(is_falling != was_falling && change != 0);
        let code = change.unsigned_abs() * 2 - turned;
        out.put_code(pick(&DC_CODEBOOKS, state), code);
        state = code;
        was_falling = is_falling;
    }

    // The same frequency of all blocks, then the next one: how many zeros, then what follows
    let (mut run_state, mut level_state) = (FIRST_RUN_STATE, FIRST_LEVEL_STATE);
    let mut run = 0;
    for i in 1..64 {
        for block in &levels {
            let level = block[i].unsigned_abs();
            if level == 0 {
                run += 1;
                continue;
            }
            out.put_code(pick(&RUN_CODEBOOKS, run_state), run);
            out.put_code(pick(&LEVEL_CODEBOOKS, level_state), level - 1);
            out.put(u32::from(block[i] < 0), 1);
            (run_state, level_state, run) = (run, level, 0);
        }
    }
    out.finish()
}

/// The alpha plane is stored without loss: changes and how long each value stays.
fn encode_alpha(alpha: &[u8]) -> Vec<u8> {
    let mut out = BitWriter::default();
    let mut before = u16::MAX;
    let mut rest = alpha;
    while let Some(&value) = rest.first() {
        let length = rest.iter().take_while(|&&a| a == value).count();
        rest = &rest[length..];

        let value = u16::from(value) * 257;
        let change = value.wrapping_sub(before) as i16;
        if (1..=64).contains(&change.unsigned_abs()) {
            out.put(0, 1);
            out.put(u32::from(change.unsigned_abs()) - 1, 6);
            out.put(u32::from(change < 0), 1);
        } else {
            out.put(1, 1);
            out.put(u32::from(change as u16), 16);
        }
        before = value;

        match length as u32 - 1 {
            0 => out.put(1, 1),
            repeats @ 1..=15 => out.put(repeats, 5),
            repeats => out.put(repeats, 16),
        }
    }
    out.finish()
}

/// BT.709 video levels, scaled to the -256..256 that the transform works with
fn to_ycbcr([r, g, b]: [u8; 3]) -> [f32; 3] {
    let (r, g, b) = (f32::from(r), f32::from(g), f32::from(b));
    let y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    [
        y * (2.0 * 219.0 / 255.0) - 224.0,
        (b - y) * (2.0 * 224.0 / 255.0 / 1.8556),
        (r - y) * (2.0 * 224.0 / 255.0 / 1.5748),
    ]
}

/// Colors where nothing is painted aren't seen, but they bleed into the edges next to them when a
/// block is compressed. The average color around takes their place.
fn fill_transparent(blocks: &mut [[Block; 3]], alpha: &[[u8; 64]]) {
    let averages: Vec<Option<[f32; 3]>> = blocks
        .iter()
        .zip(alpha)
        .map(|(planes, alpha)| {
            let total: f32 = alpha.iter().map(|&a| f32::from(a)).sum();
            (total > 0.0).then(|| {
                planes.map(|plane| {
                    let sum: f32 = plane.iter().zip(alpha).map(|(v, &a)| v * f32::from(a)).sum();
                    sum / total
                })
            })
        })
        .collect();
    let mut color = averages.iter().flatten().next().copied().unwrap_or(to_ycbcr([0; 3]));
    for ((planes, alpha), average) in blocks.iter_mut().zip(alpha).zip(averages) {
        color = average.unwrap_or(color);
        for (plane, color) in planes.iter_mut().zip(color) {
            for (value, _) in plane.iter_mut().zip(alpha).filter(|(_, &a)| a == 0) {
                *value = color;
            }
        }
    }
}

struct Picture<'a> {
    rgba: &'a [u8],
    stride: usize,
    width: usize,
    height: usize,
}

impl Picture<'_> {
    /// Beyond the edges the last pixel goes on
    fn pixel(&self, x: usize, y: usize) -> [u8; 4] {
        let at = (y.min(self.height - 1) * self.stride + x.min(self.width - 1)) * 4;
        [self.rgba[at], self.rgba[at + 1], self.rgba[at + 2], self.rgba[at + 3]]
    }

    fn encode_slice(&self, left: usize, top: usize, mbs: usize, dct: &[[f32; 8]; 8]) -> Vec<u8> {
        let mut blocks = vec![[[0f32; 64]; 3]; mbs * 4];
        let mut block_alpha = vec![[0u8; 64]; mbs * 4];
        let mut alpha = Vec::with_capacity(MAX_SLICE_PIXELS);
        for y in 0..MB {
            for x in 0..mbs * MB {
                let [r, g, b, a] = self.pixel(left + x, top + y);
                let block = x / MB * 4 + y / 8 * 2 + x % MB / 8;
                let at = y % 8 * 8 + x % 8;
                for (plane, value) in blocks[block].iter_mut().zip(to_ycbcr([r, g, b])) {
                    plane[at] = value;
                }
                block_alpha[block][at] = a;
                alpha.push(a);
            }
        }
        fill_transparent(&mut blocks, &block_alpha);

        let planes: [Vec<Block>; 3] = std::array::from_fn(|plane| {
            (0..blocks.len())
                .map(|i| {
                    // Luma goes through a macroblock in rows, chroma in columns
                    let i = if plane == 0 { i } else { i & !3 | (i & 1) << 1 | i >> 1 & 1 };
                    transform(&blocks[i][plane], dct)
                })
                .collect()
        });
        let (quantizer, color) = QUANTIZERS
            .iter()
            .map(|&q| (q, planes.each_ref().map(|plane| encode_plane(plane, q))))
            .find(|(q, color)| {
                let size: usize = color.iter().map(Vec::len).sum();
                size <= mbs * MAX_COLOR_BYTES_PER_MB || Some(q) == QUANTIZERS.last()
            })
            .expect("the last quantizer always counts");

        let mut out = vec![(SLICE_HEADER_SIZE * 8) as u8, quantizer];
        for plane in &color {
            out.extend((plane.len() as u16).to_be_bytes());
        }
        out.extend(color.concat());
        out.extend(encode_alpha(&alpha));
        out
    }
}

/// Encodes straight RGBA8 pixels. An odd last row or column is cut off, as editors expect.
pub fn encode_frame(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let stride = width as usize;
    let (width, height) = (width & !1, height & !1);
    let (Ok(frame_width), Ok(frame_height)) = (u16::try_from(width), u16::try_from(height)) else {
        return Err(format!("{width} x {height} px is too large for ProRes"));
    };
    let picture = Picture { rgba, stride, width: width as usize, height: height as usize };
    if width == 0 || height == 0 || rgba.len() < stride * picture.height * 4 {
        return Err("Nothing to encode".to_string());
    }

    let mut slices = Vec::new();
    for top in (0..picture.height).step_by(MB) {
        let mut left = 0;
        let mut rest = picture.width.div_ceil(MB);
        while rest > 0 {
            let mbs = 1 << rest.ilog2().min(LOG2_SLICE_MBS);
            slices.push((left, top, mbs));
            left += mbs * MB;
            rest -= mbs;
        }
    }
    let slice_count = u16::try_from(slices.len())
        .map_err(|_| format!("{width} x {height} px is too large for ProRes"))?;
    let dct = dct_matrix();
    let slices: Vec<Vec<u8>> = slices
        .into_par_iter()
        .map(|(left, top, mbs)| picture.encode_slice(left, top, mbs, &dct))
        .collect();

    let data_size: usize = slices.iter().map(Vec::len).sum();
    let picture_size = PICTURE_HEADER_SIZE + slices.len() * 2 + data_size;
    let frame_size = 8 + usize::from(FRAME_HEADER_SIZE) + picture_size;
    let mut out = Vec::with_capacity(frame_size);
    out.extend((frame_size as u32).to_be_bytes());
    out.extend(b"icpf");

    out.extend(FRAME_HEADER_SIZE.to_be_bytes());
    out.extend(1u16.to_be_bytes()); // version with 4:4:4 and alpha
    out.extend(b"inks");
    out.extend(frame_width.to_be_bytes());
    out.extend(frame_height.to_be_bytes());
    out.extend([0xc0, 0]); // 4:4:4, progressive
    out.extend([BT709; 3]);
    out.extend([ALPHA_16_BIT, 0]);
    out.push(3); // both matrices follow
    out.extend(MATRIX);
    out.extend(MATRIX);

    out.push((PICTURE_HEADER_SIZE * 8) as u8);
    out.extend((picture_size as u32).to_be_bytes());
    out.extend(slice_count.to_be_bytes());
    out.push((LOG2_SLICE_MBS << 4) as u8);
    for slice in &slices {
        out.extend((slice.len() as u16).to_be_bytes());
    }
    for slice in &slices {
        out.extend(slice);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reads frames the way decoders do, from the description of the format
    struct BitReader<'a> {
        bytes: &'a [u8],
        at: usize,
    }

    impl BitReader<'_> {
        fn left(&self) -> usize {
            self.bytes.len() * 8 - self.at
        }

        fn get(&mut self, bits: u32) -> u32 {
            (0..bits).fold(0, |value, _| {
                let bit = self.bytes.get(self.at / 8).map_or(0, |b| b >> (7 - self.at % 8) & 1);
                self.at += 1;
                value << 1 | u32::from(bit)
            })
        }

        fn is_padding(&self) -> bool {
            let mut rest = BitReader { bytes: self.bytes, at: self.at };
            self.left() < 32 && rest.get(self.left() as u32) == 0
        }

        fn get_code(&mut self, codebook: u8) -> u32 {
            let switch = u32::from(codebook & 3);
            let golomb = u32::from(codebook >> 2 & 7);
            let rice = u32::from(codebook >> 5);
            let mut zeros = 0;
            while self.get(1) == 0 {
                zeros += 1;
                assert!(zeros < 32, "damaged code");
            }
            if zeros > switch {
                let bits = golomb + zeros - switch - 1;
                (1 << bits | self.get(bits)) - (1 << golomb) + ((switch + 1) << rice)
            } else {
                zeros << rice | self.get(rice)
            }
        }
    }

    fn decode_plane(bytes: &[u8], count: usize, matrix: &[u8], quantizer: u8) -> Vec<Block> {
        let mut bits = BitReader { bytes, at: 0 };
        let mut levels = vec![[0i32; 64]; count];
        let code = bits.get_code(FIRST_DC_CODEBOOK) as i32;
        levels[0][0] = code >> 1 ^ -(code & 1);
        let (mut state, mut sign) = (FIRST_DC_STATE, 1);
        for i in 1..count {
            state = bits.get_code(pick(&DC_CODEBOOKS, state));
            sign = if state == 0 { 1 } else if state % 2 == 1 { -sign } else { sign };
            levels[i][0] = levels[i - 1][0] + state.div_ceil(2) as i32 * sign;
        }
        let (mut run, mut level, mut at) = (FIRST_RUN_STATE, FIRST_LEVEL_STATE, count - 1);
        while bits.left() > 0 && !bits.is_padding() {
            run = bits.get_code(pick(&RUN_CODEBOOKS, run));
            at += run as usize + 1;
            level = bits.get_code(pick(&LEVEL_CODEBOOKS, level)) + 1;
            let value = if bits.get(1) == 1 { -(level as i32) } else { level as i32 };
            levels[at % count][usize::from(SCAN[at / count])] = value;
        }
        let dct = dct_matrix();
        levels
            .iter()
            .map(|levels| {
                std::array::from_fn(|at| {
                    (0..64)
                        .map(|i| {
                            let weight = f32::from(matrix[i]) * f32::from(quantizer) / 8.0;
                            levels[i] as f32 * weight * dct[i / 8][at / 8] * dct[i % 8][at % 8]
                        })
                        .sum()
                })
            })
            .collect()
    }

    fn decode_alpha(bytes: &[u8], count: usize) -> Vec<u16> {
        let mut bits = BitReader { bytes, at: 0 };
        let mut out = Vec::new();
        let mut value = u16::MAX;
        while out.len() < count {
            let change = if bits.get(1) == 1 {
                bits.get(16) as u16
            } else {
                let size = bits.get(6) as u16 + 1;
                if bits.get(1) == 1 { size.wrapping_neg() } else { size }
            };
            value = value.wrapping_add(change);
            out.push(value);
            if bits.get(1) == 0 {
                let short = bits.get(4);
                let repeats = if short == 0 { bits.get(11) } else { short };
                out.extend(std::iter::repeat_n(value, repeats as usize));
            }
        }
        assert_eq!(out.len(), count);
        out
    }

    fn be16(bytes: &[u8], at: usize) -> usize {
        usize::from(u16::from_be_bytes([bytes[at], bytes[at + 1]]))
    }

    fn be32(bytes: &[u8], at: usize) -> usize {
        be16(bytes, at) << 16 | be16(bytes, at + 2)
    }

    fn decode_frame(frame: &[u8]) -> (usize, usize, Vec<u8>) {
        assert_eq!(be32(frame, 0), frame.len());
        assert_eq!(&frame[4..8], b"icpf");
        let header = &frame[8..];
        let (width, height) = (be16(header, 8), be16(header, 10));
        assert_eq!(header[12], 0xc0);
        assert_eq!(header[17], 2);
        let matrices = [&header[20..84], &header[84..148], &header[84..148]];

        let picture = &header[be16(header, 0)..];
        assert_eq!(be32(picture, 1), picture.len());
        let header_size = usize::from(picture[0] >> 3);
        let slice_mbs = 1usize << (picture[7] >> 4);
        let (mb_width, mb_height) = (width.div_ceil(16), height.div_ceil(16));
        let per_row = mb_width / slice_mbs + (mb_width % slice_mbs).count_ones() as usize;
        assert_eq!(be16(picture, 5), per_row * mb_height);
        let mut data = &picture[header_size + per_row * mb_height * 2..];

        let mut rgba = vec![0u8; width * height * 4];
        let (mut mb_x, mut mb_y, mut mbs) = (0, 0, slice_mbs);
        for i in 0..per_row * mb_height {
            let (slice, rest) = data.split_at(be16(picture, header_size + i * 2));
            data = rest;
            while mb_width - mb_x < mbs {
                mbs /= 2;
            }
            let mut at = usize::from(slice[0] >> 3);
            let planes: Vec<Vec<Block>> = (0..3)
                .map(|plane| {
                    let bytes = &slice[at..at + be16(slice, 2 + plane * 2)];
                    at += bytes.len();
                    decode_plane(bytes, mbs * 4, matrices[plane], slice[1])
                })
                .collect();
            let alpha = decode_alpha(&slice[at..], mbs * 256);
            for y in 0..16.min(height - mb_y * 16) {
                for x in 0..(mbs * 16).min(width - mb_x * 16) {
                    let (mb, right, below) = (x / 16 * 4, x % 16 / 8, y / 8);
                    let value = |plane: usize, block: usize| {
                        planes[plane][mb + block][y % 8 * 8 + x % 8]
                    };
                    let luma = (value(0, below * 2 + right) + 224.0) * 255.0 / 438.0;
                    let blue = luma + value(1, right * 2 + below) * 255.0 / 448.0 * 1.8556;
                    let red = luma + value(2, right * 2 + below) * 255.0 / 448.0 * 1.5748;
                    let green = (luma - 0.2126 * red - 0.0722 * blue) / 0.7152;
                    let at = ((mb_y * 16 + y) * width + mb_x * 16 + x) * 4;
                    for (c, v) in [red, green, blue].into_iter().enumerate() {
                        rgba[at + c] = v.round().clamp(0.0, 255.0) as u8;
                    }
                    let a = alpha[y * mbs * 16 + x];
                    assert_eq!(a % 257, 0);
                    rgba[at + 3] = (a / 257) as u8;
                }
            }
            mb_x += mbs;
            if mb_x == mb_width {
                (mb_x, mb_y, mbs) = (0, mb_y + 1, slice_mbs);
            }
        }
        assert!(data.is_empty());
        (width, height, rgba)
    }

    fn draw(width: u32, height: u32, color: impl Fn(u32, u32) -> [u8; 4]) -> Vec<u8> {
        (0..height).flat_map(|y| (0..width).flat_map(move |x| [x, y])).collect::<Vec<_>>()
            .chunks(2)
            .flat_map(|p| color(p[0], p[1]))
            .collect()
    }

    /// The largest difference of a color that can be seen
    fn check(rgba: &[u8], width: u32, height: u32) -> u8 {
        let (w, h, decoded) = decode_frame(&encode_frame(rgba, width, height).unwrap());
        assert_eq!((w as u32, h as u32), (width & !1, height & !1));
        let mut worst = 0;
        for y in 0..h {
            for x in 0..w {
                let was = &rgba[(y * width as usize + x) * 4..][..4];
                let is = &decoded[(y * w + x) * 4..][..4];
                assert_eq!(was[3], is[3], "alpha at {x}, {y}");
                if was[3] > 0 {
                    worst = (0..3).map(|c| was[c].abs_diff(is[c])).fold(worst, u8::max);
                }
            }
        }
        worst
    }

    #[test]
    fn keeps_a_drawing_with_transparency() {
        // Flat shapes with soft edges on nothing. 301 px end in slices of 2 and 1 macroblocks.
        let art = draw(301, 75, |x, y| {
            let distance = ((x as f32 - 150.0).powi(2) + (y as f32 - 40.0).powi(2)).sqrt();
            let alpha = ((30.0 - distance).clamp(0.0, 1.0) * 255.0) as u8;
            if x > 220 {
                [20, 60, 200, 255]
            } else if alpha > 0 {
                [220, 40, 30, alpha]
            } else {
                [0; 4]
            }
        });
        let worst = check(&art, 301, 75);
        assert!(worst <= 3, "off by {worst}");
    }

    #[test]
    fn keeps_gradients_and_every_alpha() {
        let art = draw(256, 64, |x, y| [x as u8, (y * 4) as u8, 255 - x as u8, x as u8 ^ y as u8]);
        let worst = check(&art, 256, 64);
        assert!(worst <= 3, "off by {worst}");
    }

    #[test]
    fn limits_the_size_of_noise() {
        let mut seed = 1u32;
        let noise: Vec<u8> = (0..128 * 32 * 4)
            .map(|_| {
                seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                (seed >> 24) as u8
            })
            .collect();
        check(&noise, 128, 32);
        let opaque: Vec<u8> = noise.chunks(4).flat_map(|p| [p[0], p[1], p[2], 255]).collect();
        let size = encode_frame(&opaque, 128, 32).unwrap().len();
        assert!(size < 16 * MAX_COLOR_BYTES_PER_MB + 300, "{size} bytes");
    }

    #[test]
    #[ignore = "measures the speed"]
    fn speed() {
        let art = draw(1920, 1080, |x, y| {
            let line = (x + y * 2) % 97;
            [x as u8, 40, y as u8, if line < 9 { 255 } else { 0 }]
        });
        let started = std::time::Instant::now();
        let size = encode_frame(&art, 1920, 1080).unwrap().len();
        println!("{} KB in {:?}", size / 1024, started.elapsed());
    }

    #[test]
    fn refuses_empty_pictures() {
        assert!(encode_frame(&[], 0, 4).is_err());
        assert!(encode_frame(&[0; 4], 1, 1).is_err());
        assert!(encode_frame(&[0; 16], 4, 4).is_err());
    }
}
