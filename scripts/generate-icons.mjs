// Run with node scripts/generate-icons.mjs. SVG and raster assets share a 64-unit grid.
import { writeFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';

const write = (name, data) => writeFile(new URL('../public/' + name, import.meta.url), data);
const theme = '#111722';
const background = '#0c1018';
const tile = '#10152b';
const radius = 15;

// Each arrow's tip fits the notch of the following arrow.
const arrow = [[16.4, 31], [8.3, 45.1], [12.3, 52], [30.5, 52], [36, 46.5],
  [30.5, 41], [23.34, 41], [25.9, 36.5], [18.4, 38.5]];
function rotate([x, y], angle) {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [32 + (x - 32) * c - (y - 36) * s, 36 + (x - 32) * s + (y - 36) * c]
    .map(n => Math.round(n * 100) / 100);
}
const routes = [
  ['#c58aff', '#865aff'],
  ['#718aff', '#35d5ff'],
  ['#28c6ff', '#66ffe0'],
].map(([from, to], i) => {
  const turn = point => rotate(point, -i * 2 * Math.PI / 3);
  return { from, to, points: arrow.map(turn), start: turn([11, 34]), end: turn([34, 48]) };
});

function svg() {
  const gradients = routes.map(({ start: [x, y], end: [u, v], from, to }, i) =>
    `    <linearGradient id="r${i}" gradientUnits="userSpaceOnUse" x1="${x}" y1="${y}" x2="${u}" y2="${v}">
      <stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/>
    </linearGradient>`);
  const paths = routes.map(({ points }, i) =>
    `  <path fill="url(#r${i})" d="M${points.join(' ')}Z"/>`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <title>Triad Relay</title>
  <defs>
${gradients.join('\n')}
  </defs>
  <rect width="64" height="64" rx="${radius}" fill="${tile}"/>
${paths.join('\n')}
</svg>
`;
}

function inside(points, x, y) {
  let hit = false;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[i], b = points[j];
    if ((a[1] > y) !== (b[1] > y) &&
        x < a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])) hit = !hit;
  }
  return hit;
}

const rgb = hex => [...Buffer.from(hex.slice(1), 'hex')];
const base = rgb(tile);
const paints = routes.map(({ from, to, start: [x, y], end: [u, v], points }) => {
  const a = rgb(from), b = rgb(to);
  const dx = u - x, dy = v - y;
  function color(px, py) {
    const t = ((px - x) * dx + (py - y) * dy) / (dx * dx + dy * dy);
    const weight = Math.max(0, Math.min(1, t));
    return a.map((n, i) => n + (b[i] - n) * weight);
  }
  return { points, color };
});

// Supersample coverage, averaging RGB only over opaque samples for straight alpha.
function raster(size) {
  const samples = size <= 48 ? 12 : 4;
  const raw = Buffer.alloc(size * (1 + size * 4)); // filter byte 0 per scanline
  let offset = 0;
  for (let row = 0; row < size; row++) {
    offset++;
    for (let col = 0; col < size; col++) {
      let r = 0, g = 0, b = 0, count = 0;
      for (let j = 0; j < samples; j++) {
        const y = (row + (j + 0.5) / samples) * 64 / size;
        for (let i = 0; i < samples; i++) {
          const x = (col + (i + 0.5) / samples) * 64 / size;
          const dx = Math.max(0, Math.abs(x - 32) - (32 - radius));
          const dy = Math.max(0, Math.abs(y - 32) - (32 - radius));
          if (dx * dx + dy * dy > radius * radius) continue;
          const paint = paints.find(p => inside(p.points, x, y));
          const color = paint ? paint.color(x, y) : base;
          r += color[0]; g += color[1]; b += color[2]; count++;
        }
      }
      raw[offset++] = Math.round(r / (count || 1));
      raw[offset++] = Math.round(g / (count || 1));
      raw[offset++] = Math.round(b / (count || 1));
      raw[offset++] = Math.round(255 * count / (samples * samples));
    }
  }
  return raw;
}

function chunk(type, data) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4);
  data.copy(out, 8);
  let crc = -1;
  for (const byte of out.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  out.writeUInt32BE(~crc >>> 0, out.length - 4);
  return out;
}

function png(size) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6; // RGBA
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raster(size), { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

function ico(sizes) {
  const dir = Buffer.alloc(6 + 16 * sizes.length);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(sizes.length, 4);
  let offset = dir.length;
  const images = sizes.map((size, i) => {
    const image = png(size);
    const entry = 6 + 16 * i;
    dir[entry] = dir[entry + 1] = size === 256 ? 0 : size;
    dir.writeUInt16LE(1, entry + 4);
    dir.writeUInt16LE(32, entry + 6);
    dir.writeUInt32LE(image.length, entry + 8);
    dir.writeUInt32LE(offset, entry + 12);
    offset += image.length;
    return image;
  });
  return Buffer.concat([dir, ...images]);
}

await write('icon.svg', svg());
await write('favicon.ico', ico([16, 24, 32, 48, 256]));
const sizes = [192, 512];
for (const size of sizes) await write(`icon-${size}.png`, png(size));
await write('manifest.webmanifest', JSON.stringify({
  name: 'Triad Relay', short_name: 'Triad Relay', id: '/', start_url: '/', scope: '/',
  display: 'standalone', theme_color: theme, background_color: background,
  icons: sizes.map(size => ({
    src: `/icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png',
  })),
}, null, 2) + '\n');
