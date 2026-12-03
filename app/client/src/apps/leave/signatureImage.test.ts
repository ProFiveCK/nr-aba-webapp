import { describe, expect, it } from 'vitest';
import { inkOnly } from './signatureImage';

// A width x height RGBA image of one colour, with `ink` pixels drawn at [x, y].
function image(width: number, height: number, paper: [number, number, number, number], ink: [number, number][] = []) {
    const pixels = new Uint8ClampedArray(width * height * 4);
    for (let p = 0; p < width * height; p++) pixels.set(paper, p * 4);
    for (const [x, y] of ink) pixels.set([20, 30, 120, 255], (y * width + x) * 4);
    return pixels;
}
const alpha = (pixels: Uint8ClampedArray, width: number, x: number, y: number) => pixels[(y * width + x) * 4 + 3];

describe('inkOnly', () => {
    it('clears white paper and finds the ink', () => {
        const pixels = image(10, 6, [255, 255, 255, 255], [[2, 1], [7, 4], [5, 3]]);
        expect(inkOnly(pixels, 10, 6)).toEqual({ left: 2, top: 1, width: 6, height: 4 });
        expect(alpha(pixels, 10, 0, 0)).toBe(0);
        expect(alpha(pixels, 10, 7, 4)).toBe(255);
    });

    it('treats the greyish paper of a phone photo as paper', () => {
        const pixels = image(10, 6, [185, 182, 178, 255], [[4, 2]]);
        expect(inkOnly(pixels, 10, 6)).toEqual({ left: 4, top: 2, width: 1, height: 1 });
        expect(alpha(pixels, 10, 9, 5)).toBe(0);
    });

    it('keeps a signature that already has a transparent background', () => {
        const pixels = image(8, 4, [0, 0, 0, 0], [[1, 1], [6, 2]]);
        expect(inkOnly(pixels, 8, 4)).toEqual({ left: 1, top: 1, width: 6, height: 2 });
    });

    it('finds nothing on blank paper', () => {
        expect(inkOnly(image(8, 4, [250, 250, 250, 255]), 8, 4)).toBeNull();
    });
});
