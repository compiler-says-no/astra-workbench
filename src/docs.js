'use strict';

/**
 * 零依赖文档读写：
 * - 读：txt/md/csv/json/html 等文本；docx / xlsx / pptx（纯 JS 解析 OOXML）；pdf（macOS PDFKit 或 pdftotext）；macOS 还支持 doc/rtf/odt（textutil）
 * - 写：md/txt/html/csv 直接写；docx、xlsx、pptx（纯 JS 生成标准 OOXML zip）；pdf（macOS CoreGraphics/PDFKit 小工具生成）
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

/* ------------------------------ 最小 ZIP 读写 ------------------------------ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipRead(buf) {
  // 找 End of Central Directory
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw new Error('不是有效的 zip / Office 文件（找不到 ZIP 目录）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const files = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataOff = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.slice(dataOff, dataOff + compSize);
    try {
      let data;
      if (method === 0) data = comp;
      else if (method === 8) data = zlib.inflateRawSync(comp);
      else continue;
      files.set(name, data);
    } catch (_) {
      /* 跳过损坏条目 */
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function zipWrite(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() / 2) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const crc = crc32(raw);
    const comp = zlib.deflateRawSync(raw);
    const useComp = comp.length < raw.length;
    const body = useComp ? comp : raw;
    const method = useComp ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(dosTime, 12);
    cen.writeUInt16LE(dosDate, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + body.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cenBuf, end]);
}

/* ------------------------------ XML 小工具 ------------------------------ */

function decodeXml(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

function encodeXml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colName(n) {
  let s = '';
  n += 1;
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/* ------------------------------ 读取 ------------------------------ */

const TEXT_EXT = /\.(txt|md|markdown|json|csv|tsv|log|ya?ml|xml|html?|css|js|mjs|cjs|ts|tsx|jsx|py|java|kt|go|rs|c|cc|cpp|h|hpp|cs|sh|bat|cmd|ps1|sql|ini|conf|toml)$/i;

function readDocx(buf) {
  const files = zipRead(buf);
  const xml = files.get('word/document.xml');
  if (!xml) throw new Error('docx 中找不到 word/document.xml');
  let s = xml.toString('utf8');
  s = s.replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>/g, '\n').replace(/<\/w:p>/g, '\n');
  s = s.replace(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g, (m, t) => decodeXml(t));
  s = s.replace(/<[^>]+>/g, '');
  s = decodeXml(s);
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

function readXlsx(buf) {
  const files = zipRead(buf);
  const shared = [];
  const ss = files.get('xl/sharedStrings.xml');
  if (ss) {
    const xml = ss.toString('utf8');
    const re = /<si[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = re.exec(xml))) {
      const parts = [];
      const tre = /<t[^>]*>([\s\S]*?)<\/t>/g;
      let t;
      while ((t = tre.exec(m[1]))) parts.push(decodeXml(t[1]));
      shared.push(parts.join(''));
    }
  }
  const sheetName = Array.from(files.keys())
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort()[0];
  if (!sheetName) throw new Error('xlsx 中找不到工作表');
  const xml = files.get(sheetName).toString('utf8');
  const rows = [];
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const cells = [];
    const cellRe = /<c([^>]*)>([\s\S]*?)<\/c>|<c([^>]*)\/>/g;
    let cm;
    while ((cm = cellRe.exec(rm[1]))) {
      const attrs = cm[1] || cm[3] || '';
      const inner = cm[2] || '';
      const ref = (attrs.match(/r="([A-Z]+)\d+"/) || [])[1];
      const type = (attrs.match(/t="([^"]+)"/) || [])[1] || '';
      let val = '';
      if (type === 's') {
        const v = (inner.match(/<v[^>]*>([\s\S]*?)<\/v>/) || [])[1];
        val = shared[Number(v)] != null ? shared[Number(v)] : '';
      } else if (type === 'inlineStr') {
        const re = /<t[^>]*>([\s\S]*?)<\/t>/g;
        let t;
        const parts = [];
        while ((t = re.exec(inner))) parts.push(decodeXml(t[1]));
        val = parts.join('');
      } else if (type === 'b') {
        const v = (inner.match(/<v[^>]*>([\s\S]*?)<\/v>/) || [])[1];
        val = v === '1' ? 'TRUE' : 'FALSE';
      } else {
        val = decodeXml((inner.match(/<v[^>]*>([\s\S]*?)<\/v>/) || [])[1] || '');
      }
      // 按列号补齐空单元格
      if (ref) {
        let idx = 0;
        for (const ch of ref) idx = idx * 26 + (ch.charCodeAt(0) - 64);
        idx -= 1;
        while (cells.length < idx) cells.push('');
        cells[idx] = val;
      } else cells.push(val);
    }
    if (cells.some((c) => c !== '')) rows.push(cells.join('\t'));
  }
  return rows.join('\n');
}

function readPptx(buf) {
  const files = zipRead(buf);
  const slides = Array.from(files.keys())
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => Number(a.match(/slide(\d+)\.xml/)[1]) - Number(b.match(/slide(\d+)\.xml/)[1]));
  if (!slides.length) throw new Error('pptx 中找不到幻灯片');
  return slides
    .map((name, i) => {
      const xml = files.get(name).toString('utf8');
      const texts = [];
      const pRe = /<a:p[^>]*>([\s\S]*?)<\/a:p>/g;
      let pm;
      while ((pm = pRe.exec(xml))) {
        const parts = [];
        const tRe = /<a:t[^>]*>([\s\S]*?)<\/a:t>/g;
        let tm;
        while ((tm = tRe.exec(pm[1]))) parts.push(decodeXml(tm[1]));
        if (parts.join('').trim()) texts.push(parts.join(''));
      }
      return `--- 第 ${i + 1} 页 ---\n${texts.join('\n')}`;
    })
    .join('\n\n');
}

function readPdf(filePath) {
  // 1) pdftotext（如果装了 poppler）
  try {
    const r = spawnSync('pdftotext', ['-layout', filePath, '-'], { encoding: 'utf8', timeout: 20000 });
    if (r.status === 0 && r.stdout && r.stdout.trim()) return r.stdout.trim();
  } catch (_) {
    /* ignore */
  }
  // 2) macOS PDFKit 小工具
  if (process.platform === 'darwin') {
    const r = runSwiftTool('pdf-mac.swift', 'astra-pdf', [filePath]);
    if (r.ok) return r.stdout.trim() || '（PDF 没有可提取的文字，可能是扫描件）';
    throw new Error('PDF 读取失败：' + (r.error || '未知错误'));
  }
  throw new Error('当前系统没有可用的 PDF 文本提取工具（macOS 开箱可用；Windows 建议先转成 docx/txt，或安装 poppler 的 pdftotext）');
}

function runSwiftTool(swiftName, binName, args) {
  const binDir = path.join(process.env.ASTRA_DATA_DIR ? path.resolve(process.env.ASTRA_DATA_DIR) : path.join(__dirname, '..', 'data'), 'bin');
  const bin = path.join(binDir, binName);
  const src = path.join(__dirname, swiftName);
  if (!fs.existsSync(bin)) {
    try {
      fs.mkdirSync(binDir, { recursive: true });
      const c = spawnSync('swiftc', ['-O', src, '-o', bin], { encoding: 'utf8', timeout: 60000 });
      if (c.status !== 0) {
        return { ok: false, error: '编译系统工具失败（需要 Xcode 命令行工具）：' + String(c.stderr || '').slice(0, 200) };
      }
    } catch (err) {
      return { ok: false, error: '找不到 swiftc：' + err.message };
    }
  }
  const r = spawnSync(bin, args, { encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) return { ok: false, error: String(r.stderr || r.stdout || '执行失败').slice(0, 300) };
  return { ok: true, stdout: String(r.stdout || '') };
}

function readDocument(filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return { error: `文件不存在：${filePath}` };
  const ext = path.extname(filePath).toLowerCase();
  const maxSize = 30 * 1024 * 1024;
  if (fs.statSync(filePath).size > maxSize) return { error: '文件超过 30MB，暂不支持读取' };
  try {
    if (TEXT_EXT.test(ext)) {
      const text = fs.readFileSync(filePath, 'utf8');
      return { result: `文件：${filePath}（${text.length} 字符）\n\n${text.slice(0, 24000)}${text.length > 24000 ? '\n…（内容过长已截断）' : ''}` };
    }
    if (['.docx', '.xlsx', '.pptx'].includes(ext)) {
      const buf = fs.readFileSync(filePath);
      let text = ext === '.docx' ? readDocx(buf) : ext === '.xlsx' ? readXlsx(buf) : readPptx(buf);
      return { result: `文件：${filePath}（${ext} 解析结果，${text.length} 字符）\n\n${text.slice(0, 24000)}${text.length > 24000 ? '\n…（内容过长已截断）' : ''}` };
    }
    if (ext === '.pdf') {
      const text = readPdf(filePath);
      return { result: `文件：${filePath}（PDF 解析结果，${text.length} 字符）\n\n${text.slice(0, 24000)}${text.length > 24000 ? '\n…（内容过长已截断）' : ''}` };
    }
    if (process.platform === 'darwin' && ['.doc', '.rtf', '.odt', '.html', '.htm'].includes(ext)) {
      const r = spawnSync('/usr/bin/textutil', ['-convert', 'txt', '-stdout', filePath], { encoding: 'utf8', timeout: 20000 });
      if (r.status !== 0) return { error: 'textutil 转换失败：' + String(r.stderr || '').slice(0, 200) };
      const text = String(r.stdout || '');
      return { result: `文件：${filePath}（${ext} 解析结果）\n\n${text.slice(0, 24000)}` };
    }
    return { error: `暂不支持读取 ${ext} 文件（支持 txt/md/csv/json/代码、docx、xlsx、pptx、pdf；macOS 还支持 doc/rtf/odt）` };
  } catch (err) {
    return { error: '读取文档失败：' + (err.message || err) };
  }
}

/* ------------------------------ 生成 ------------------------------ */

function buildDocx(text) {
  const paras = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let body = '';
  for (const line of paras) {
    let runProps = '';
    let content = line;
    let style = '';
    if (/^###\s+/.test(line)) {
      content = line.replace(/^###\s+/, '');
      runProps = '<w:b/>';
      style = '<w:pPr><w:spacing w:before="120" w:after="60"/></w:pPr>';
    } else if (/^##\s+/.test(line)) {
      content = line.replace(/^##\s+/, '');
      runProps = '<w:b/><w:sz w:val="30"/>';
      style = '<w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr>';
    } else if (/^#\s+/.test(line)) {
      content = line.replace(/^#\s+/, '');
      runProps = '<w:b/><w:sz w:val="36"/>';
      style = '<w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>';
    } else if (/^\s*[-*]\s+/.test(line)) {
      content = '• ' + line.replace(/^\s*[-*]\s+/, '');
    }
    content = content.replace(/\*\*(.+?)\*\*/g, '$1');
    body += `<w:p>${style}<w:r><w:rPr>${runProps}<w:rFonts w:eastAsia="Microsoft YaHei"/></w:rPr><w:t xml:space="preserve">${encodeXml(content)}</w:t></w:r></w:p>`;
  }
  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    body +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>' +
    '</w:body></w:document>';
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '</Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '</Relationships>';
  return zipWrite([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: documentXml },
  ]);
}

function parseTable(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [];
  if (raw.includes('\t')) return raw.split('\n').map((l) => l.split('\t'));
  // 简易 CSV 解析（支持双引号）
  return raw.split('\n').map((line) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') q = false;
        else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else cur += ch;
    }
    out.push(cur);
    return out;
  });
}

function buildXlsx(text) {
  const rows = parseTable(text);
  let sheetRows = '';
  rows.forEach((cells, r) => {
    let cs = '';
    cells.forEach((v, c) => {
      const val = String(v == null ? '' : v);
      const isNum = /^-?\d+(\.\d+)?$/.test(val.trim()) && val.trim() !== '';
      if (isNum) cs += `<c r="${colName(c)}${r + 1}"><v>${val.trim()}</v></c>`;
      else cs += `<c r="${colName(c)}${r + 1}" t="inlineStr"><is><t xml:space="preserve">${encodeXml(val)}</t></is></c>`;
    });
    sheetRows += `<row r="${r + 1}">${cs}</row>`;
  });
  const sheetXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    sheetRows +
    '</sheetData></worksheet>';
  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>';
  const wbRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '</Relationships>';
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '</Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  return zipWrite([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ]);
}

function splitPptSlides(text) {
  const raw = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!raw) return [{ title: '', body: [] }];
  let chunks;
  if (/\n---\n/.test(raw)) chunks = raw.split(/\n---\n/);
  else chunks = raw.split(/(?=^#\s+)/m);
  const slides = [];
  for (const chunk of chunks) {
    const lines = chunk.split('\n');
    let title = '';
    const body = [];
    const firstIdx = lines.findIndex((l) => /^#\s+/.test(l.trim()));
    if (firstIdx >= 0) {
      title = lines[firstIdx].replace(/^#\s+/, '').trim();
      lines.forEach((l, i) => { if (i !== firstIdx) body.push(l); });
    } else {
      title = (lines[0] || '').trim();
      body.push(...lines.slice(1));
    }
    const cleanedBody = body
      .map((l) => l.replace(/^\s*[-*]\s+/, '').replace(/^##+\s+/, '').trim())
      .filter((l) => l !== '');
    if (title || cleanedBody.length) slides.push({ title, body: cleanedBody });
  }
  return slides.length ? slides : [{ title: '', body: [] }];
}

function buildPptx(text) {
  const slides = splitPptSlides(text);
  const slideEntries = [];
  const slideRels = [];
  slides.forEach((slide, i) => {
    const bodyParas = slide.body
      .map((line) => `<a:p><a:r><a:rPr lang="zh-CN" sz="2000"/><a:t xml:space="preserve">${encodeXml(line)}</a:t></a:r></a:p>`)
      .join('');
    const slideXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
      'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
      '<p:cSld><p:spTree>' +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
      '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="685800" y="457200"/><a:ext cx="10820400" cy="1280160"/></a:xfrm></p:spPr>' +
      `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="3200" b="1"/><a:t xml:space="preserve">${encodeXml(slide.title)}</a:t></a:r></a:p></p:txBody></p:sp>` +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="685800" y="1905000"/><a:ext cx="10820400" cy="4267200"/></a:xfrm></p:spPr>' +
      `<p:txBody><a:bodyPr/><a:lstStyle/>${bodyParas}</p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sld>';
    slideEntries.push({ name: `ppt/slides/slide${i + 1}.xml`, data: slideXml });
    slideRels.push(`<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
  });
  const sldIdLst = slides.map((_, i) => `<p:sldId id="${i + 2}" r:id="rId${i + 1}"/>`).join('');
  const presRels = slides.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`).join('');
  const presentationXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    `<p:sldIdLst>${sldIdLst}</p:sldIdLst></p:presentation>`;
  const presRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `${presRels}</Relationships>`;
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    slideRels.join('') +
    '</Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
    '</Relationships>';
  return zipWrite([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'ppt/presentation.xml', data: presentationXml },
    { name: 'ppt/_rels/presentation.xml.rels', data: presRelsXml },
    ...slideEntries,
  ]);
}

function htmlFromText(text) {
  return (
    '<!DOCTYPE html><html><head><meta charset="utf-8"><style>body{font-family:"PingFang SC","Microsoft YaHei",sans-serif;font-size:12pt;line-height:1.7;padding:24px;}pre{white-space:pre-wrap;font-family:inherit;}</style></head><body><pre>' +
    encodeXml(String(text || '')) +
    '</pre></body></html>'
  );
}

function findPdfBrowser() {
  if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const candidates = [
      path.join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(pf, 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
    ];
    return candidates.find((p) => fs.existsSync(p)) || null;
  }
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
    return candidates.find((p) => fs.existsSync(p)) || null;
  }
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'msedge']) {
    const r = spawnSync('sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' });
    if (r.status === 0 && String(r.stdout || '').trim()) return String(r.stdout).trim();
  }
  return null;
}

function pdfViaHeadlessBrowser(filePath, html) {
  const browser = findPdfBrowser();
  if (!browser) return { ok: false, error: '未在本机找到 Chrome / Edge，无法由浏览器打印 PDF' };
  const tmpHtml = path.join(require('os').tmpdir(), `astra-pdf-${Date.now()}.html`);
  fs.writeFileSync(tmpHtml, html, 'utf8');
  const args = ['--headless', '--disable-gpu', '--no-sandbox', `--print-to-pdf=${filePath}`, '--print-to-pdf-no-header', tmpHtml];
  const r = spawnSync(browser, args, { encoding: 'utf8', timeout: 30000 });
  try { fs.unlinkSync(tmpHtml); } catch (_) { /* ignore */ }
  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 100) return { ok: true };
  return { ok: false, error: String(r.stderr || r.stdout || 'headless 未产出 PDF').slice(0, 200) };
}

function createDocument(filePath, content, format) {
  const fmt = String(format || path.extname(filePath).replace(/^\./, '') || 'txt').toLowerCase();
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    if (fmt === 'md' || fmt === 'markdown' || fmt === 'txt' || fmt === 'csv' || fmt === 'tsv' || fmt === 'json' || fmt === 'html' || fmt === 'htm' || fmt === 'xml') {
      fs.writeFileSync(filePath, String(content ?? ''), 'utf8');
      return { result: `已生成 ${filePath}（${fmt}，${Buffer.byteLength(String(content ?? ''), 'utf8')} 字节）`, path: filePath };
    }
    if (fmt === 'docx') {
      fs.writeFileSync(filePath, buildDocx(content));
      return { result: `已生成 Word 文档 ${filePath}（docx）`, path: filePath };
    }
    if (fmt === 'xlsx') {
      fs.writeFileSync(filePath, buildXlsx(content));
      return { result: `已生成 Excel 表格 ${filePath}（xlsx，内容按行/制表符或逗号分列）`, path: filePath };
    }
    if (fmt === 'pdf') {
      const plain = String(content || '')
        .replace(/^#{1,6}\s*/gm, '')
        .replace(/\*\*(.+?)\*\*/g, '$1');
      if (process.platform === 'darwin') {
        const tmpTxt = path.join(require('os').tmpdir(), `astra-doc-${Date.now()}.txt`);
        fs.writeFileSync(tmpTxt, plain, 'utf8');
        const r = runSwiftTool('pdf-gen-mac.swift', 'astra-pdfgen', [filePath, tmpTxt]);
        try {
          fs.unlinkSync(tmpTxt);
        } catch (_) {
          /* ignore */
        }
        if (r.ok && fs.existsSync(filePath) && fs.statSync(filePath).size > 100) {
          return { result: `已生成 PDF 文档 ${filePath}（${Math.max(1, Math.round(fs.statSync(filePath).size / 1024))} KB）`, path: filePath };
        }
        return { error: 'PDF 生成失败：' + String((r && r.error) || '未知错误').slice(0, 200) + '（可改用 docx）' };
      }
      const r = pdfViaHeadlessBrowser(filePath, htmlFromText(plain));
      if (r.ok && fs.existsSync(filePath) && fs.statSync(filePath).size > 100) {
        return { result: `已生成 PDF 文档 ${filePath}（${Math.max(1, Math.round(fs.statSync(filePath).size / 1024))} KB）`, path: filePath };
      }
      return { error: '当前系统未能生成 PDF：' + String(r.error || '未知错误') + '（可先生成 docx/html，再另存为 PDF）' };
    }
    if (fmt === 'pptx') {
      fs.writeFileSync(filePath, buildPptx(content));
      return { result: `已生成 PPT 演示 ${filePath}（pptx；# 标题分页，--- 分隔幻灯片）`, path: filePath };
    }
    return { error: `不支持的文档格式：${fmt}（支持 md/txt/html/csv/json、docx、xlsx、pptx、pdf）` };
  } catch (err) {
    return { error: '生成文档失败：' + (err.message || err) };
  }
}

module.exports = { readDocument, createDocument, zipRead, zipWrite, buildDocx, buildXlsx, buildPptx, readDocx, readXlsx, readPptx };