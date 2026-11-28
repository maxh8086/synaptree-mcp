function protectFencedHeadings(text) {
  const lines = text.split('\n');
  const output = [];
  let fence = null;

  for (const line of lines) {
    const marker = line.match(/^\s*(```+|~~~+)/)?.[1];
    if (marker && (!fence || marker[0] === fence[0])) {
      fence = fence ? null : marker;
    }

    output.push(fence ? line.replace(/^#+(?=\s)/, marks => '\u0000'.repeat(marks.length)) : line);
  }

  return output.join('\n');
}

function splitLongParagraph(paragraph, maxChars) {
  const pieces = [];

  for (const line of paragraph.split('\n')) {
    if (line.length <= maxChars) {
      pieces.push(line);
      continue;
    }

    let part = '';
    for (const word of line.split(/(\s+)/).filter(Boolean)) {
      if (word.length > maxChars) {
        if (part) pieces.push(part);
        part = '';
        for (let i = 0; i < word.length; i += maxChars) {
          pieces.push(word.slice(i, i + maxChars));
        }
      } else if (part.length + word.length <= maxChars) {
        part += word;
      } else {
        if (part) pieces.push(part);
        part = word;
      }
    }

    if (part) pieces.push(part);
  }

  return pieces;
}

export function* chunkMarkdown(text, maxChars = 1500) {
  maxChars = Math.max(1, Math.floor(maxChars));
  text = String(text ?? '').replace(/\r\n?/g, '\n');

  const sections = [];
  let headers = [];
  let body = [];
  let bodyEmittedForHeaders = false;

  const flush = () => {
    if (body.some(line => line.trim())) {
      sections.push({ headers: [...headers], body: body.join('\n').trim() });
      bodyEmittedForHeaders = true;
    }
    body = [];
  };

  for (const line of protectFencedHeadings(text).split('\n')) {
    const heading = line.match(/^(#+)\s+.*$/);
    if (heading) {
      const level = heading[1].length;
      if (!body.some(item => item.trim()) && headers.length && level <= headers.at(-1).level) {
        sections.push({ headers: [...headers], body: '' });
      }
      flush();
      headers = headers.filter(item => item.level < level);
      headers.push({ level, text: line.replaceAll('\u0000', '#') });
      bodyEmittedForHeaders = false;
    } else {
      body.push(line.replaceAll('\u0000', '#'));
    }
  }
  flush();

  if (!bodyEmittedForHeaders && headers.length) {
    sections.push({ headers: [...headers], body: '' });
  }

  const emitSection = section => {
    const hierarchy = section.headers.map(item => item.text).join('\n');
    const hierarchyLimit = Math.floor(maxChars / 2);
    const prefix = hierarchy.length > hierarchyLimit ? hierarchy.slice(0, hierarchyLimit) : hierarchy;
    const bodyLimit = Math.max(1, maxChars - (prefix ? prefix.length + 1 : 0));
    const paragraphs = section.body.split(/\n\s*\n/).filter(value => value.trim());
    const output = [];
    if (!paragraphs.length && hierarchy.trim()) {
      output.push(hierarchy.slice(0, maxChars));
      return output;
    }
    let packed = '';

    const emit = () => {
      const chunk = [prefix, packed.trim()].filter(Boolean).join('\n');
      if (chunk) output.push(chunk);
      packed = '';
    };

    for (const paragraph of paragraphs) {
      const pieces = paragraph.length <= bodyLimit ? [paragraph] : splitLongParagraph(paragraph, bodyLimit);
      for (const piece of pieces) {
        if (packed && packed.length + 2 + piece.length > bodyLimit) emit();
        if (packed) packed += '\n\n';
        packed += piece;
        if (packed.length >= bodyLimit) emit();
      }
    }

    if (packed) emit();
    return output;
  };

  for (const section of sections) {
    for (const chunk of emitSection(section)) {
      if (chunk.trim() && chunk.length <= maxChars) yield chunk;
    }
  }

}
