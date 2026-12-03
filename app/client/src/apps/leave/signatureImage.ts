// A scanned or photographed signature is cleaned up in the browser before it
// is uploaded, so it prints like ink on the leave form: the paper colour turns
// transparent (the form's lines show through) and the blank margins are cut
// away (the signature fills its space on the line).

const WORKING_SIDE = 2400; // large phone photos are reduced first, for speed
export const SIGNATURE_MAX_SIDE = 1200;

/**
 * Makes paper-coloured pixels transparent, in place, and returns the bounds of
 * what is left (the ink), or null when nothing is. The paper's brightness is
 * read from the image itself, so a greyish phone photo works like a white scan.
 */
export function inkOnly(pixels: Uint8ClampedArray, width: number, height: number) {
    const count = width * height, light = new Uint8Array(count), histogram = new Array<number>(256).fill(0);
    for (let p = 0; p < count; p++) {
        const i = p * 4;
        light[p] = Math.round(0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]);
        histogram[pixels[i + 3] ? light[p] : 255]++; // a transparent pixel counts as white paper
    }
    // Most of a signature image is paper: take its brightness as the level
    // that 70% of the pixels reach.
    let seen = 0, paper = 255;
    for (let level = 0; level < 256; level++) { seen += histogram[level]; if (seen >= count * 0.7) { paper = level; break; } }
    const clear = paper - 25, solid = Math.max(0, paper - 90);
    let left = width, top = height, right = -1, bottom = -1;
    for (let p = 0; p < count; p++) {
        const i = p * 4, ink = Math.min(1, Math.max(0, (clear - light[p]) / (clear - solid)));
        pixels[i + 3] = Math.round(pixels[i + 3] * ink);
        if (pixels[i + 3] > 64) {
            const x = p % width, y = (p - x) / width;
            if (x < left) left = x; if (x > right) right = x;
            if (y < top) top = y; if (y > bottom) bottom = y;
        }
    }
    return right < 0 ? null : { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/** Turns the chosen image file into a trimmed PNG with a transparent background. */
export async function prepareSignature(file: Blob): Promise<Blob> {
    const bitmap = await createImageBitmap(file).catch(() => { throw new Error('Choose a PNG or JPEG image of the signature.'); });
    const reduce = Math.min(1, WORKING_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * reduce)); canvas.height = Math.max(1, Math.round(bitmap.height * reduce));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('This browser cannot read images. Try another browser.');
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const ink = inkOnly(image.data, image.width, image.height);
    if (!ink) throw new Error('No signature found in this image. Use dark ink on plain paper.');
    context.putImageData(image, 0, 0);
    const pad = 4, x = Math.max(0, ink.left - pad), y = Math.max(0, ink.top - pad);
    const w = Math.min(canvas.width - x, ink.width + 2 * pad), h = Math.min(canvas.height - y, ink.height + 2 * pad);
    const scale = Math.min(1, SIGNATURE_MAX_SIDE / Math.max(w, h));
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(w * scale)); out.height = Math.max(1, Math.round(h * scale));
    out.getContext('2d')?.drawImage(canvas, x, y, w, h, 0, 0, out.width, out.height);
    return new Promise((resolve, reject) => out.toBlob((blob) => blob ? resolve(blob) : reject(new Error('The signature could not be prepared. Try another image.')), 'image/png'));
}
