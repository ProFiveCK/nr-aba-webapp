import qrcode from 'qrcode-generator';

export const QUIET = 4; // modules of white around the code, as scanners expect

/** A QR code as one SVG path on a grid of `size` modules. Made here, sent nowhere. */
export function qrPath(text: string): { size: number; path: string } {
  const qr = qrcode(0, 'M');
  qr.addData(text, /^[0-9A-Z $%*+\-./:]*$/.test(text) ? 'Alphanumeric' : 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  let path = '';
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) if (qr.isDark(row, col)) path += `M${col} ${row}h1v1h-1z`;
  }
  return { size, path };
}

/** The same code as SVG markup, for printouts. */
export function qrSvg(text: string, className = ''): string {
  const { size, path } = qrPath(text);
  const box = size + QUIET * 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-${QUIET} -${QUIET} ${box} ${box}" class="${className}" shape-rendering="crispEdges">`
    + `<rect x="-${QUIET}" y="-${QUIET}" width="${box}" height="${box}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
