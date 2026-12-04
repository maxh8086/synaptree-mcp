import { createRequire } from 'node:module';
import { deflateSync } from 'node:zlib';

const require = createRequire(import.meta.url);

export function textPdf(lines) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${lines.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${lines.length} >>`,
  ];
  lines.forEach((line, i) => {
    const page = 3 + i * 3;
    const stream = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${page + 1} 0 R >> >> /Contents ${page + 2} 0 R >>`);
    objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  });
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

export function repeatedTextPdf(targetCodePoints) {
  const payloadPoints = targetCodePoints;
  const itemCount = Math.ceil(payloadPoints / 80);
  const baseLength = Math.floor(payloadPoints / itemCount);
  let extra = payloadPoints % itemCount;
  const chunks = Array.from({ length: itemCount }, () => 'a'.repeat(baseLength + (extra-- > 0 ? 1 : 0)));
  const body = `BT /F1 1 Tf 72 720 Td ${chunks.map((chunk) => `(${chunk}) Tj`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 2000000 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(body)} >>\nstream\n${body}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

export function japaneseCidPdf() {
  const text = 'BT /F1 12 Tf 72 720 Td <4E2D6587> Tj ET';
  const unicode = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n2 beginbfchar\n<4E2D> <4E2D>\n<6587> <6587>\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 8 0 R >>',
    '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 7 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 5 >> /FontDescriptor 6 0 R /DW 1000 >>',
    '<< /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>',
    `<< /Length ${Buffer.byteLength(unicode)} >>\nstream\n${unicode}\nendstream`,
    `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

export function imageOnlyPdf() {
  const content = 'q 16 0 0 16 0 0 cm /Im0 Do Q';
  const image = '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 7 /Filter /ASCIIHexDecode >>\nstream\nFF0000>\nendstream';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    image,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

// Build simple image pages from { content, images: { name: { width, height, ...dictionary } } }.
export function rasterPagesPdf(pages, { mediaBox = [0, 0, 72, 72] } = {}) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
  ];
  const imageObjects = [];
  const formObjects = [];
  const fontObjects = [];
  const imageBase = 3 + pages.length * 2;
  let imageCount = 0;
  let formCount = 0;
  let fontCount = 0;
  const refs = pages.map(() => ({ images: {}, forms: {}, fonts: {} }));
  pages.forEach((page, index) => {
    for (const name of Object.keys(page.images || {})) refs[index].images[name] = imageBase + imageCount++;
  });
  pages.forEach((page, index) => {
    for (const name of Object.keys(page.forms || {})) refs[index].forms[name] = imageBase + imageCount + formCount++;
  });
  pages.forEach((page, index) => {
    if (page.helvetica) refs[index].fonts.F1 = imageBase + imageCount + formCount + fontCount++;
  });
  pages.forEach((page, index) => {
    const pageId = 3 + index * 2;
    const contentId = pageId + 1;
    const imageRefs = [];
    for (const [name, image] of Object.entries(page.images || {})) {
      const imageId = refs[index].images[name];
      imageRefs.push(`/${name} ${imageId} 0 R`);
      const { width, height, stream = 'FF>', length = Buffer.byteLength(stream), dictionary: customDictionary, ...extra } = image;
      const dictionary = customDictionary || Object.entries(extra).map(([key, value]) => `/${key} ${value}`).join(' ');
      imageObjects.push(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ${customDictionary ? '' : '/ColorSpace /DeviceRGB /BitsPerComponent 8'} ${dictionary} /Length ${length} >>\nstream\n${stream}\nendstream`);
    }
    const forms = Object.entries(page.forms || {}).map(([name]) => `/${name} ${refs[index].forms[name]} 0 R`);
    const xobjects = [...imageRefs, ...forms];
    const fonts = Object.entries(refs[index].fonts).map(([name, id]) => `/${name} ${id} 0 R`);
    const resources = xobjects.length || fonts.length ? ` /Resources << ${xobjects.length ? `/XObject << ${xobjects.join(' ')} >>` : ''} ${fonts.length ? `/Font << ${fonts.join(' ')} >>` : ''} >>` : '';
    const box = page.mediaBox || mediaBox;
    const cropBox = page.cropBox ? ` /CropBox [${page.cropBox.join(' ')}]` : '';
    const rotate = page.rotate ? ` /Rotate ${page.rotate}` : '';
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [${box.join(' ')}]${cropBox}${rotate}${resources} /Contents ${contentId} 0 R >>`);
    const content = page.content || '';
    objects.push(`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`);
  });
  objects.push(...imageObjects);
  pages.forEach((page) => {
    for (const [name, form] of Object.entries(page.forms || {})) {
      const stream = form.content;
      formObjects.push(`<< /Type /XObject /Subtype /Form /BBox [${(form.bbox || [0, 0, 72, 72]).join(' ')}] /Resources ${form.resources || '<< >>'} /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    }
    if (page.helvetica) fontObjects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  });
  objects.push(...formObjects, ...fontObjects);
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'binary');
}

export function sevenPagePreflightPdf() {
  const inlineTile = 'BI /W 1 /H 1 /CS /RGB /BPC 8 ID abc EI';
  const form = [0, 1, 2, 3].map((i) => `q 1 0 0 1 ${(i % 2) * 36} ${Math.floor(i / 2) * 36} cm ${inlineTile} Q`).join('\n');
  return rasterPagesPdf([
    { content: '' },
    { content: '0 0 72 72 re f' },
    { mediaBox: [0, 0, 72, 144], cropBox: [0, 0, 72, 144], rotate: 90,
      content: 'q 36 0 0 144 0 0 cm /Scan Do Q', images: { Scan: { width: 1, height: 1, Filter: '/ASCIIHexDecode', stream: '000000>' } } },
    { content: 'q 72 0 0 72 0 0 cm /Tiles Do Q', forms: { Tiles: { content: form } } },
    { content: 'q 72 0 0 72 0 0 cm /Stencil Do Q', images: { Stencil: {
      width: 1, height: 1, dictionary: '/ImageMask true /BitsPerComponent 1 /Decode [1 0]', stream: '80>',
    } } },
    { content: 'q 72 0 0 72 0 0 cm /Scan Do Q BT /F1 10 Tf 3 Tr 2 2 Td (hidden) Tj ET',
      helvetica: true, images: { Scan: { width: 1, height: 1, stream: 'FFFFFF>' } } },
    { content: 'q 72 0 0 72 0 0 cm /Scan Do Q BT /F1 10 Tf 0 Tr 2 60 Td (header text) Tj ET',
      helvetica: true, images: { Scan: { width: 1, height: 1, stream: 'FFFFFF>' } } },
  ]);
}
// A blank first page followed by a lossless raster scan, then blank pages as requested.
export async function scannedPdf(pageCount = 2, imagePath = new URL('../fixtures/images/text-light.png', import.meta.url), { repeatImagePages = 1 } = {}) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const image = await loadImage(imagePath);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const rgba = context.getImageData(0, 0, image.width, image.height).data;
  const rgb = Buffer.alloc(image.width * image.height * 3);
  for (let src = 0, dst = 0; src < rgba.length; src += 4) {
    rgb[dst++] = rgba[src]; rgb[dst++] = rgba[src + 1]; rgb[dst++] = rgba[src + 2];
  }
  const compressed = deflateSync(rgb);
  const objects = [];
  const kids = [];
  const scanIndices = new Set(Array.from({ length: Math.min(pageCount, Math.max(1, repeatImagePages)) }, (_, i) => pageCount === 1 ? 0 : i + 1));
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${Array.from({ length: pageCount }, (_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pageCount} >>`);
  for (let i = 0; i < pageCount; i++) {
    const pageId = 3 + i * 2;
    if (scanIndices.has(i)) {
      const imageId = 3 + pageCount * 2;
      const contentId = pageId + 1;
      objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`);
      const stream = 'q 460 0 0 250 76 271 cm /Im0 Do Q';
      objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    } else {
      objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>`);
      objects.push('<< /Length 0 >>\nstream\n\nendstream');
    }
  }
  const imageId = objects.length + 1;
  objects.push(`<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n${compressed.toString('latin1')}\nendstream`);
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
