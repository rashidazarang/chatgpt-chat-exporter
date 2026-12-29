// A ZIP needs actual PDF bytes. Generate a paginated transcript directly from
// the same Markdown, without opening a print dialog, loading fonts or evaluating
// markup. All PDF syntax below is ASCII; binary streams have byte-based lengths.
async function renderArchivePdf(doc, markdown, images = []) {
    const win = doc?.defaultView;
    const encoder = new TextEncoder();
    // Object 1 is the catalog, 2 the page tree, and 3 the shared fonts.
    const objects = [null, '<< /Type /Catalog /Pages 2 0 R >>', null, null];
    const add = value => `${objects.push(value) - 1} 0 R`;
    const stream = (data, extra = '') => add([`<< /Length ${data.length} ${extra} >>\nstream\n`, data, '\nendstream']);
    const fonts = ['Helvetica', 'Helvetica-Bold', 'Courier'].map((name, i) =>
        `/F${i} ${add(`<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`)}`);
    const canvas = win?.CanvasRenderingContext2D && doc.createElement('canvas');
    let ctx;
    try {
        ctx = canvas && canvas.getContext('2d');
    } catch { /* Canvas may be disabled. Keep the text layer in that case. */ }

    // Only local pixels ever reach the PDF. Flatten transparency on white and
    // keep previews smaller than the original files supplied alongside it.
    function jpeg(width, height, paint) {
        canvas.width = width;
        canvas.height = height;
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, width, height);
        paint();
        const url = canvas.toDataURL('image/jpeg', 0.92);
        if (!url.startsWith('data:image/jpeg;base64,')) throw new Error('JPEG encoding unavailable');
        const binary = win.atob(url.slice(url.indexOf(',') + 1));
        const data = new Uint8Array(binary.length);
        for (let i = 0; i < data.length; i++) data[i] = binary.charCodeAt(i);
        return stream(data, `/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode`);
    }

    const previews = new Map(images.map(image => [image.path, { data: image.data }]));
    async function preview(image) {
        if (!ctx || !win.createImageBitmap || image.attempted) return;
        image.attempted = true;
        let bitmap;
        try {
            bitmap = await win.createImageBitmap(new win.Blob([image.data]));
            const scale = Math.min(1, 1032 / bitmap.width, 880 / bitmap.height);
            const width = Math.max(1, Math.round(bitmap.width * scale));
            const height = Math.max(1, Math.round(bitmap.height * scale));
            const ref = jpeg(width, height, () => ctx.drawImage(bitmap, 0, 0, width, height));
            image.preview = { ref, width: width / 2, height: height / 2 };
        } catch {
            // Retain the caption and path even when the image cannot decode.
        } finally {
            bitmap?.close();
        }
    }

    // Standard PDF fonts cover Western text. Give other scripts local Type 3
    // glyphs with explicit Unicode mappings so copying and searching still work.
    // Paint joined characters together, including emoji sequences.
    const glyphs = new Map();
    const extraFonts = [];
    function glyph(text) {
        if (glyphs.has(text)) return glyphs.get(text);
        let group = extraFonts.at(-1);
        if (!group || group.length === 100) {
            group = [];
            extraFonts.push(group);
        }
        const code = (group.length + 1).toString(16).padStart(2, '0');
        const name = `G${code}`;
        let width = 600;
        let picture = '';
        let draw = 'BT /F0 1000 Tf (?) Tj ET';
        if (ctx) {
            try {
                const font = '48px sans-serif';
                ctx.font = font;
                const pixels = Math.max(1, Math.min(2700, Math.ceil(ctx.measureText(text).width)));
                width = Math.round(pixels * 1000 / 48);
                picture = jpeg(pixels, 72, () => {
                    ctx.font = font;
                    ctx.direction = rightToLeft.test(text) ? 'rtl' : 'ltr';
                    ctx.textAlign = 'left';
                    ctx.fillStyle = '#172b38';
                    ctx.fillText(text, 0, 52, pixels);
                });
                draw = `${width} 0 0 1500 0 -417 cm /${name} Do`;
            } catch { /* Text extraction still has the Unicode mapping. */ }
        }
        const unicode = utf16Hex(text);
        const proc = stream(`${width} 0 d0\n${draw}`);
        group.push({ name, code, unicode, proc, width, picture });
        const result = { font: extraFonts.length, code };
        glyphs.set(text, result);
        return result;
    }

    function utf16Hex(text) {
        let hex = '';
        for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, '0');
        return hex;
    }

    function unicodeFonts() {
        extraFonts.forEach((group, i) => {
            const cmap = stream(`/CIDInit /ProcSet findresource begin 12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Unicode${i} def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
${group.length} beginbfchar
${group.map(g => `<${g.code}> <${g.unicode}>`).join('\n')}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`);
            const maxWidth = Math.max(...group.map(g => g.width));
            const ref = add(`<< /Type /Font /Subtype /Type3 /FontBBox [0 -417 ${maxWidth} 1083] /FontMatrix [0.001 0 0 0.001 0 0]
/FirstChar 1 /LastChar ${group.length} /Widths [${group.map(g => g.width).join(' ')}]
/Encoding << /Type /Encoding /Differences [1 ${group.map(g => '/' + g.name).join(' ')}] >>
/CharProcs << ${group.map(g => `/${g.name} ${g.proc}`).join(' ')} >> /ToUnicode ${cmap}
/Resources << /Font << ${fonts[0]} >> /XObject << ${group.filter(g => g.picture).map(g => `/${g.name} ${g.picture}`).join(' ')} >> >> >>`);
            fonts.push(`/U${i + 1} ${ref}`);
        });
    }

    const punctuation = '€\0‚ƒ„…†‡ˆ‰Š‹Œ\0Ž\0\0‘’“”•–—˜™š›œ\0žŸ';
    const rightToLeft = /[\u0590-\u08ff]/;
    const segmenter = typeof Intl.Segmenter === 'function' && new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    function* graphemes(text) {
        if (!/[^\x00-\xff]/.test(text)) {
            yield* text;
        } else if (segmenter) {
            for (const { segment } of segmenter.segment(text)) yield segment;
        } else {
            // Older engines: keep combining marks, flags and joined emoji together.
            const clusters = /\p{Regional_Indicator}{2}|.[\p{Mark}\p{Emoji_Modifier}]*(?:\u200d.[\p{Mark}\p{Emoji_Modifier}]*)*/gsu;
            for (const match of text.matchAll(clusters)) yield match[0];
        }
    }

    const needsGlyph = c => c.length > 1 || (c.charCodeAt(0) > 255 && !punctuation.includes(c));

    // The PDF's Unicode runs are bounded in code points, but must break only
    // between complete graphemes, just like the lines they belong to.
    function* textRuns(text) {
        let run = '', points = 0;
        for (const c of graphemes(text)) {
            const count = needsGlyph(c) ? Array.from(c).length : 0;
            if (run && (Boolean(count) !== Boolean(points) || points + count > 48)) {
                yield run;
                run = '';
                points = 0;
            }
            const index = !count && c.charCodeAt(0) > 255 ? punctuation.indexOf(c) : -1;
            run += index < 0 ? c : String.fromCharCode(128 + index);
            points += count;
        }
        if (run) yield run;
    }

    function textCommands(text, font, size) {
        const unicode = run => {
            const g = glyph(run);
            return `/U${g.font} ${size} Tf <${g.code}> Tj `;
        };
        // Keep bidirectional runs together so the browser can shape them.
        if (ctx && rightToLeft.test(text) && text.length <= 120) return unicode(text);
        let result = '';
        for (const run of textRuns(text)) {
            if (/[^\x00-\xff]/.test(run)) {
                result += unicode(run);
            } else {
                // Escape delimiters and write non-ASCII bytes as octal, never
                // copying raw user data into PDF instructions.
                const literal = run.replace(/[()\\\x80-\xff]/g, c =>
                    '\\' + (c.charCodeAt(0) < 128 ? c : c.charCodeAt(0).toString(8)));
                result += `/F${font} ${size} Tf (${literal}) Tj `;
            }
        }
        return result;
    }

    // Wrap by estimated glyph advance, splitting unbroken URLs and code in a
    // single pass. Keep a little slack for font substitutions in PDF readers.
    const widths = new Map();
    function advance(c, font) {
        const unicode = needsGlyph(c);
        if (unicode && (!ctx || c.charCodeAt(0) > 0x2000)) return 1.1;
        if (font === 2 && !unicode) return 0.6;
        const key = font + c;
        if (!widths.has(key)) {
            if (ctx) {
                ctx.font = unicode ? '100px sans-serif' : `${font ? 'bold ' : ''}100px Arial, sans-serif`;
                widths.set(key, Math.max(0.25, ctx.measureText(c).width / 100));
            } else {
                widths.set(key, /[iIl.,'! ]/.test(c) ? 0.34 : /[a-z0-9]/.test(c) && !/[mw]/.test(c) ? 0.62 : 1);
            }
        }
        return widths.get(key);
    }

    function* wrap(text, font, size) {
        const limit = 494 / size;
        let line = '', width = 0, space = 0, before = 0;
        for (const c of graphemes(text)) {
            const step = advance(c, font);
            if (width + step > limit && line) {
                if (space && space < line.length) {
                    yield line.slice(0, space);
                    line = line.slice(space);
                    width -= before;
                } else {
                    yield line;
                    line = '';
                    width = 0;
                }
                space = 0;
            }
            line += c;
            width += step;
            if (c === ' ') {
                space = line.length;
                before = width;
            }
        }
        if (line) yield line;
    }

    const pages = [];
    let lines = [], pictures = [], y = 744;
    function finishPage() {
        const count = pages.length + 1;
        lines.push(`0.44 g BT /F0 9 Tf 48 29 Td (Chat Exporter   /   ${count}) Tj ET`);
        const content = stream(lines.join('\n'));
        pages.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${content} /Resources << /Font 3 0 R /XObject << ${pictures.join(' ')} >> >> >>`));
        lines = [];
        pictures = [];
        y = 744;
    }
    function fit(height) {
        if (y - height < 50) finishPage();
    }

    let fence = '', recap = false;
    for (let line of markdown.split(/\r?\n/)) {
        const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (marker && (!fence || (marker[1].startsWith(fence) && !marker[2].trim()))) {
            fence = fence ? '' : marker[1];
            y -= 4;
            continue;
        }
        if (!line.trim()) {
            y -= fence ? 13 : 5;
            continue;
        }
        if (!fence && line === '---') {
            if (y > 72) lines.push(`0.84 G 0.5 w 48 ${y - 3} m 564 ${y - 3} l S`);
            y -= 12;
            continue;
        }
        const heading = !fence && /^(#{1,6})\s+/.exec(line);
        // Local links on their own line double as file captions in print.
        const caption = !fence && /^!?\[((?:\\.|[^\[\]\\])*)\]\(((?:files|images)\/[^()\s]+)\)$/.exec(line);
        if (caption) {
            let path = caption[2];
            try { path = decodeURIComponent(path); } catch { /* Keep a literal percent. */ }
            const label = caption[1].replace(/\\([\[\]\\])/g, '$1');
            line = label ? label + '  ·  ' + path : path;
        }
        const size = fence ? 9 : caption ? 10 : heading ? [0, 21, 16, 13, 12, 11, 11][heading[1].length] : 11;
        const font = fence ? 2 : heading ? 1 : 0;
        if (heading) {
            line = line.slice(heading[0].length);
            fit(size + 36);
        }
        if (!fence) {
            line = line.replace(/^\*\*([^*]+)\*\*/, '$1');
            if (line.startsWith('<small><strong>Reasoning / progress:</strong>')) recap = true;
            if (recap) {
                recap = !line.endsWith('</small>');
                line = line.replace(/<\/?(?:small|strong)>|<br>/g, '')
                    .replaceAll('&lt;', '<').replaceAll('&gt;', '>')
                    .replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&amp;', '&');
            }
        }
        line = line.replaceAll('\t', '    ').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').normalize('NFC');
        for (const part of wrap(line, font, size)) {
            fit(size + 5);
            y -= size;
            const color = heading ? '0.02 0.36 0.34' : caption ? '0.26 0.36 0.40' : '0.09 0.16 0.22';
            lines.push(`${color} rg BT 48 ${y} Td ${textCommands(part, font, size)}ET`);
            y -= 5;
        }
        if (!fence && previews.size) {
            for (const match of line.matchAll(/\bimages\/image-\d+\.\w+\b/g)) {
                const image = previews.get(match[0]);
                if (!image) continue;
                await preview(image);
                if (!image.preview) continue;
                const { ref, width, height } = image.preview;
                fit(height + 12);
                y -= height + 6;
                const name = 'I' + pictures.length;
                pictures.push(`/${name} ${ref}`);
                lines.push(`q ${width} 0 0 ${height} 48 ${y} cm /${name} Do Q`);
                y -= 6;
            }
        }
    }
    finishPage();
    unicodeFonts();
    objects[2] = `<< /Type /Pages /Count ${pages.length} /Kids [${pages.join(' ')}] >>`;
    objects[3] = `<< ${fonts.join(' ')} >>`;

    const chunks = [], offsets = [];
    let length = 0;
    function write(part) {
        const bytes = typeof part === 'string' ? encoder.encode(part) : part;
        chunks.push(bytes);
        length += bytes.length;
    }
    write('%PDF-1.7\n');
    for (let i = 1; i < objects.length; i++) {
        offsets.push(String(length).padStart(10, '0') + ' 00000 n \n');
        write(`${i} 0 obj\n`);
        const object = objects[i];
        if (Array.isArray(object)) object.forEach(write);
        else write(object);
        write('\nendobj\n');
    }
    write(`xref\n0 ${objects.length}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`);
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

module.exports = renderArchivePdf;
