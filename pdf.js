import * as pdfjsLib from "./vendor/pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("vendor/pdf.worker.min.mjs");

const TARGET_LANG = "zh-TW";
const PDF_SCALE = 1.45;
const MAX_TRANSLATED_LINES_PER_PAGE = 90;
const CONTEXT_BATCH_CHAR_LIMIT = 4200;
const MAX_DOCUMENT_SEGMENTS = 700;

const input = document.getElementById("pdfInput");
const fileMeta = document.getElementById("fileMeta");
const translateButton = document.getElementById("translateButton");
const copyButton = document.getElementById("copyButton");
const downloadBilingualButton = document.getElementById("downloadBilingualButton");
const downloadTranslationButton = document.getElementById("downloadTranslationButton");
const clearButton = document.getElementById("clearButton");
const statusNode = document.getElementById("status");
const results = document.getElementById("results");

const translationCache = new Map();
let selectedFile = null;
let renderedPages = [];
let translatedText = [];
let exportRecords = [];
let currentDocumentTitle = "";
let currentExportMode = "";
let isWorking = false;

input.addEventListener("change", handleFileSelection);
translateButton.addEventListener("click", translateSelectedPdf);
copyButton.addEventListener("click", copyTranslations);
downloadBilingualButton.addEventListener("click", () => downloadTranslationFile("bilingual"));
downloadTranslationButton.addEventListener("click", () => downloadTranslationFile("translation"));
clearButton.addEventListener("click", clearAll);

function handleFileSelection(event) {
  const file = event.target.files?.[0] || null;
  selectedFile = file;
  renderedPages = [];
  translatedText = [];
  exportRecords = [];
  currentDocumentTitle = "";
  currentExportMode = "";
  results.textContent = "";

  if (!file) {
    setStatus("請先選擇一份文件。");
    fileMeta.textContent = "尚未選擇文件";
    translateButton.disabled = true;
    copyButton.disabled = true;
    downloadBilingualButton.disabled = true;
    downloadTranslationButton.disabled = true;
    clearButton.disabled = true;
    return;
  }

  fileMeta.textContent = `${file.name} · ${formatBytes(file.size)}`;
  setStatus("文件已選擇，PDF 會保留原頁面翻譯，其他格式會產生雙語對照。");
  translateButton.disabled = false;
  copyButton.disabled = true;
  downloadBilingualButton.disabled = true;
  downloadTranslationButton.disabled = true;
  clearButton.disabled = false;
}

async function translateSelectedPdf() {
  if (!selectedFile || isWorking) return;

  isWorking = true;
  translateButton.disabled = true;
  copyButton.disabled = true;
  downloadBilingualButton.disabled = true;
  downloadTranslationButton.disabled = true;
  results.textContent = "";
  renderedPages = [];
  translatedText = [];
  exportRecords = [];
  currentDocumentTitle = selectedFile.name;
  currentExportMode = "";

  try {
    if (isPdfFile(selectedFile)) {
      await translatePdfFile(selectedFile);
    } else {
      await translateDocumentFile(selectedFile);
    }
  } catch (error) {
    console.error("[Document Translator] Failed:", error);
    setStatus(`處理失敗：${error.message || "未知錯誤"}`);
  } finally {
    isWorking = false;
    translateButton.disabled = false;
  }
}

async function translatePdfFile(file) {
  setStatus("正在讀取並渲染 PDF...");
  renderedPages = await renderPdfPages(file);

  const totalLines = renderedPages.reduce((count, page) => count + page.lines.length, 0);
  if (totalLines === 0) {
    setStatus("沒有抽到可翻譯文字。掃描版 PDF 需要先 OCR。");
    return;
  }

  await translateRenderedPages(renderedPages, totalLines);
  currentExportMode = "pdf";
  enableExportButtons();
  setStatus(`完成，共在 PDF 上加入 ${translatedText.length} 行中文翻譯。`);
}

async function translateDocumentFile(file) {
  setStatus("正在解析文件...");
  const documentData = await extractDocumentSegments(file);
  const segments = documentData.segments
    .filter((segment) => isUsefulEnglishText(segment.text))
    .slice(0, MAX_DOCUMENT_SEGMENTS);

  if (segments.length === 0) {
    setStatus("沒有抽到可翻譯的英文文字。");
    return;
  }

  renderBilingualDocument(documentData.title || file.name, segments);
  await translateBilingualSegments(segments);
  currentExportMode = "document";
  enableExportButtons();
  setStatus(`完成，共翻譯 ${translatedText.length} 段文字。`);
}

async function renderPdfPages(file) {
  const data = await file.arrayBuffer();
  const documentTask = pdfjsLib.getDocument({ data });
  const pdf = await documentTask.promise;
  const pages = [];

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    setStatus(`正在渲染 PDF：第 ${pageNumber} / ${pdf.numPages} 頁`);

    const page = await pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale: PDF_SCALE });
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { alpha: false });

    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.style.width = `${Math.ceil(viewport.width)}px`;
    canvas.style.height = `${Math.ceil(viewport.height)}px`;

    await page.render({ canvasContext: context, viewport }).promise;

    const content = await page.getTextContent();
    const lines = groupTextItemsIntoPositionedLines(content.items, viewport)
      .filter((line) => isUsefulEnglishText(line.text))
      .slice(0, MAX_TRANSLATED_LINES_PER_PAGE);

    const pageNode = renderPageNode(pageNumber, canvas, viewport, lines);
    results.appendChild(pageNode);
    pages.push({ pageNumber, lines, pageNode });
  }

  return pages;
}

function renderPageNode(pageNumber, canvas, viewport, lines) {
  const section = document.createElement("section");
  section.className = "pdfPage";
  section.dataset.page = String(pageNumber);

  const header = document.createElement("div");
  header.className = "pageHeader";
  header.textContent = `第 ${pageNumber} 頁`;

  const pageSurface = document.createElement("div");
  pageSurface.className = "pageSurface";
  pageSurface.style.width = `${Math.ceil(viewport.width)}px`;
  pageSurface.style.height = `${Math.ceil(viewport.height)}px`;
  pageSurface.appendChild(canvas);

  if (lines.length === 0) {
    const notice = document.createElement("div");
    notice.className = "pageNotice";
    notice.textContent = "這一頁沒有抽到可翻譯的英文文字。";
    pageSurface.appendChild(notice);
  }

  lines.forEach((line, index) => {
    const overlay = document.createElement("div");
    overlay.className = "translationOverlay";
    overlay.dataset.line = String(index);
    overlay.textContent = "翻譯中...";
    overlay.style.left = `${clamp(line.left, 6, viewport.width - 80)}px`;
    overlay.style.top = `${clamp(line.top + line.height + 2, 6, viewport.height - 34)}px`;
    overlay.style.maxWidth = `${clamp(line.width + 90, 130, viewport.width - line.left - 12)}px`;
    overlay.style.fontSize = `${clamp(line.height * 0.72, 10, 15)}px`;
    pageSurface.appendChild(overlay);
  });

  section.append(header, pageSurface);
  return section;
}

function groupTextItemsIntoPositionedLines(items, viewport) {
  const lineMap = new Map();

  items.forEach((item) => {
    const text = normalizeText(item.str || "");
    if (!text) return;

    const [x, baselineY] = viewport.convertToViewportPoint(
      item.transform?.[4] || 0,
      item.transform?.[5] || 0
    );
    const height = Math.max(Math.abs(item.transform?.[3] || 0) * PDF_SCALE, 9);
    const top = baselineY - height;
    const width = Math.max((item.width || text.length * 5) * PDF_SCALE, 8);
    const key = Math.round(top / 4) * 4;
    const line = lineMap.get(key) || [];

    line.push({ x, top, width, height, text });
    lineMap.set(key, line);
  });

  return Array.from(lineMap.values())
    .map((lineItems) => {
      const sorted = lineItems.sort((a, b) => a.x - b.x);
      const left = Math.min(...sorted.map((item) => item.x));
      const right = Math.max(...sorted.map((item) => item.x + item.width));
      const top = Math.min(...sorted.map((item) => item.top));
      const height = Math.max(...sorted.map((item) => item.height));

      return {
        left,
        top,
        width: right - left,
        height,
        text: normalizeText(sorted.map((item) => item.text).join(" "))
      };
    })
    .sort((a, b) => a.top - b.top || a.left - b.left);
}

async function translateRenderedPages(pages, totalLines) {
  let completed = 0;

  for (const page of pages) {
    const overlays = Array.from(page.pageNode.querySelectorAll(".translationOverlay"));
    let pageTranslations = [];

    try {
      setStatus(`正在根據第 ${page.pageNumber} 頁上下文翻譯...`);
      pageTranslations = await translateLinesWithPageContext(page.lines.map((line) => line.text));
    } catch (error) {
      console.warn("[PDF Translator] Context translation failed, falling back to line mode:", error);
      pageTranslations = [];
    }

    for (let index = 0; index < page.lines.length; index += 1) {
      const line = page.lines[index];
      const overlay = overlays[index];

      completed += 1;
      setStatus(`正在把上下文翻譯疊到 PDF：${completed} / ${totalLines}`);

      try {
        const translation = pageTranslations[index] || await translateText(line.text);
        overlay.textContent = translation || "沒有可顯示的翻譯。";
        translatedText.push(translation);
        exportRecords.push({
          pageNumber: page.pageNumber,
          source: line.text,
          translation,
          left: line.left,
          top: parseFloat(overlay.style.top) || line.top,
          maxWidth: overlay.style.maxWidth,
          fontSize: overlay.style.fontSize
        });
      } catch (error) {
        overlay.dataset.error = "true";
        overlay.textContent = "翻譯失敗";
      }
    }
  }
}

async function extractDocumentSegments(file) {
  const extension = getFileExtension(file.name);

  if (extension === "docx") return extractDocxSegments(file);
  if (extension === "epub") return extractEpubSegments(file);
  if (extension === "html" || extension === "htm") return extractHtmlSegments(await file.text(), file.name);
  if (extension === "json") return extractJsonSegments(await file.text(), file.name);
  if (extension === "srt" || extension === "vtt") return extractSubtitleSegments(await file.text(), file.name);
  if (extension === "md" || extension === "markdown") return extractMarkdownSegments(await file.text(), file.name);

  return extractPlainTextSegments(await file.text(), file.name);
}

async function extractDocxSegments(file) {
  const entries = await readZipEntries(await file.arrayBuffer());
  const documentXml = entries.get("word/document.xml");
  if (!documentXml) throw new Error("DOCX 內找不到 word/document.xml。");

  const xml = await entryToText(documentXml);
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const paragraphs = Array.from(document.querySelectorAll("w\\:p, p"))
    .map((paragraph) => Array.from(paragraph.querySelectorAll("w\\:t, t"))
      .map((node) => node.textContent || "")
      .join(""))
    .map(normalizeText)
    .filter(Boolean);

  return {
    title: file.name,
    segments: paragraphs.map((text, index) => ({ id: `docx-${index}`, text }))
  };
}

async function extractEpubSegments(file) {
  const entries = await readZipEntries(await file.arrayBuffer());
  const contentEntries = Array.from(entries.values())
    .filter((entry) => /\.(xhtml|html|htm)$/i.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));

  if (contentEntries.length === 0) throw new Error("ePub 內找不到 HTML 章節。");

  const segments = [];
  for (const entry of contentEntries) {
    const html = await entryToText(entry);
    const extracted = extractHtmlSegments(html, entry.name).segments;
    extracted.forEach((segment) => segments.push({
      id: `epub-${segments.length}`,
      text: segment.text
    }));
  }

  return { title: file.name, segments };
}

function extractHtmlSegments(html, title) {
  const document = new DOMParser().parseFromString(html, "text/html");
  document.querySelectorAll("script, style, noscript, svg").forEach((node) => node.remove());

  const selectors = "h1,h2,h3,h4,h5,h6,p,li,blockquote,figcaption,td,th";
  const elements = Array.from(document.querySelectorAll(selectors));
  const segments = elements
    .map((element, index) => ({
      id: `html-${index}`,
      text: normalizeText(element.textContent || "")
    }))
    .filter((segment) => segment.text);

  if (segments.length > 0) return { title, segments };
  return extractPlainTextSegments(document.body?.textContent || html, title);
}

function extractJsonSegments(jsonText, title) {
  try {
    const value = JSON.parse(jsonText);
    const strings = [];
    collectJsonStrings(value, strings);
    return {
      title,
      segments: strings.map((text, index) => ({ id: `json-${index}`, text }))
    };
  } catch (error) {
    return extractPlainTextSegments(jsonText, title);
  }
}

function collectJsonStrings(value, strings) {
  if (typeof value === "string") {
    const text = normalizeText(value);
    if (text) strings.push(text);
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item) => collectJsonStrings(item, strings));
    return;
  }

  if (value && typeof value === "object") {
    Object.values(value).forEach((item) => collectJsonStrings(item, strings));
  }
}

function extractSubtitleSegments(text, title) {
  const segments = text
    .replace(/^WEBVTT[^\n]*\n/i, "")
    .split(/\n{2,}/)
    .map((block) => block
      .split(/\r?\n/)
      .filter((line) => !/^\d+$/.test(line.trim()))
      .filter((line) => !/-->/.test(line))
      .join(" "))
    .map(normalizeText)
    .filter(Boolean)
    .map((line, index) => ({ id: `subtitle-${index}`, text: line }));

  return { title, segments };
}

function extractMarkdownSegments(text, title) {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "");

  return extractPlainTextSegments(cleaned, title, "markdown");
}

function extractPlainTextSegments(text, title, prefix = "text") {
  const segments = text
    .split(/\n{2,}|(?<=[.!?])\s+(?=[A-Z])/)
    .map(normalizeText)
    .filter(Boolean)
    .map((line, index) => ({ id: `${prefix}-${index}`, text: line }));

  return { title, segments };
}

function renderBilingualDocument(title, segments) {
  results.textContent = "";

  const documentNode = document.createElement("section");
  documentNode.className = "bilingualDocument";

  const header = document.createElement("div");
  header.className = "pageHeader";
  header.textContent = title;
  documentNode.appendChild(header);

  segments.forEach((segment, index) => {
    const pair = document.createElement("article");
    pair.className = "bilingualPair";
    pair.dataset.index = String(index);

    const source = document.createElement("div");
    source.className = "bilingualSource";
    source.textContent = segment.text;

    const translation = document.createElement("div");
    translation.className = "bilingualTranslation";
    translation.textContent = "等待翻譯...";

    pair.append(source, translation);
    documentNode.appendChild(pair);
  });

  results.appendChild(documentNode);
}

async function translateBilingualSegments(segments) {
  const translations = await translateLinesWithPageContext(segments.map((segment) => segment.text));
  const nodes = Array.from(results.querySelectorAll(".bilingualTranslation"));

  for (let index = 0; index < segments.length; index += 1) {
    setStatus(`正在產生雙語對照：${index + 1} / ${segments.length}`);
    const node = nodes[index];

    try {
      const translation = translations[index] || await translateText(segments[index].text);
      node.textContent = translation || "沒有可顯示的翻譯。";
      translatedText.push(translation);
      exportRecords.push({
        source: segments[index].text,
        translation
      });
    } catch (error) {
      node.dataset.error = "true";
      node.textContent = "翻譯失敗";
    }
  }
}

async function translateLinesWithPageContext(lines) {
  const translations = new Array(lines.length);
  const batches = buildContextBatches(lines);

  for (const batch of batches) {
    const translatedBatch = await translateMarkedBatch(batch);
    translatedBatch.forEach((translation, index) => {
      translations[batch[index].sourceIndex] = translation;
    });
  }

  return translations;
}

function buildContextBatches(lines) {
  const batches = [];
  let current = [];
  let currentLength = 0;

  lines.forEach((text, sourceIndex) => {
    const markedLine = markLine(current.length, text);
    if (current.length > 0 && currentLength + markedLine.length > CONTEXT_BATCH_CHAR_LIMIT) {
      batches.push(current);
      current = [];
      currentLength = 0;
    }

    const lineInBatch = {
      sourceIndex,
      text,
      markerIndex: current.length
    };
    current.push(lineInBatch);
    currentLength += markLine(lineInBatch.markerIndex, text).length + 1;
  });

  if (current.length > 0) batches.push(current);
  return batches;
}

async function translateMarkedBatch(batch) {
  const markedText = batch.map((line) => markLine(line.markerIndex, line.text)).join("\n");
  const translated = await translateText(markedText);
  const parsed = parseMarkedTranslations(translated, batch.length);

  if (parsed.length === batch.length && parsed.every(Boolean)) {
    return parsed;
  }

  return Promise.all(batch.map((line) => translateText(line.text)));
}

function markLine(index, text) {
  return `[[IT-${index}]] ${text}`;
}

function parseMarkedTranslations(text, expectedCount) {
  const translations = new Array(expectedCount);
  const pattern = /\[\[IT-(\d+)]]\s*([\s\S]*?)(?=\s*\[\[IT-\d+]]|$)/g;
  let match = pattern.exec(text);

  while (match) {
    const index = Number(match[1]);
    if (Number.isInteger(index) && index >= 0 && index < expectedCount) {
      translations[index] = normalizeTranslation(match[2]);
    }
    match = pattern.exec(text);
  }

  return translations;
}

function normalizeTranslation(text) {
  return normalizeText(
    text
      .replace(/^[:：\-–—\s]+/, "")
  );
}

async function readZipEntries(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(arrayBuffer);
  const entries = new Map();
  const endOffset = findEndOfCentralDirectory(view);

  if (endOffset < 0) throw new Error("無法讀取 ZIP 結構。");

  const centralDirectorySize = view.getUint32(endOffset + 12, true);
  const centralDirectoryOffset = view.getUint32(endOffset + 16, true);
  let offset = centralDirectoryOffset;
  const end = centralDirectoryOffset + centralDirectorySize;

  while (offset < end) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;

    const compressionMethod = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const fileNameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const nameBytes = bytes.slice(offset + 46, offset + 46 + fileNameLength);
    const name = new TextDecoder().decode(nameBytes).replace(/\\/g, "/");

    if (!name.endsWith("/")) {
      entries.set(name, {
        name,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        bytes
      });
    }

    offset += 46 + fileNameLength + extraLength + commentLength;
  }

  return entries;
}

function findEndOfCentralDirectory(view) {
  for (let offset = view.byteLength - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset;
  }
  return -1;
}

async function entryToText(entry) {
  const data = await entryToUint8Array(entry);
  return new TextDecoder("utf-8").decode(data);
}

async function entryToUint8Array(entry) {
  const view = new DataView(entry.bytes.buffer);
  const offset = entry.localHeaderOffset;

  if (view.getUint32(offset, true) !== 0x04034b50) {
    throw new Error(`ZIP entry header 錯誤：${entry.name}`);
  }

  const fileNameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + fileNameLength + extraLength;
  const compressed = entry.bytes.slice(dataStart, dataStart + entry.compressedSize);

  if (entry.compressionMethod === 0) return compressed;
  if (entry.compressionMethod !== 8) {
    throw new Error(`不支援的 ZIP 壓縮方式：${entry.compressionMethod}`);
  }

  if (!("DecompressionStream" in window)) {
    throw new Error("目前瀏覽器不支援解壓 DOCX/ePub 所需的 DecompressionStream。");
  }

  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const buffer = await new Response(stream).arrayBuffer();
  const result = new Uint8Array(buffer);

  if (entry.uncompressedSize && result.length !== entry.uncompressedSize) {
    return result.slice(0, entry.uncompressedSize);
  }

  return result;
}

async function translateText(text) {
  if (translationCache.has(text)) return translationCache.get(text);

  const endpoint = new URL("https://translate.googleapis.com/translate_a/single");
  endpoint.searchParams.set("client", "gtx");
  endpoint.searchParams.set("sl", "en");
  endpoint.searchParams.set("tl", TARGET_LANG);
  endpoint.searchParams.set("dt", "t");
  endpoint.searchParams.set("q", text);

  const response = await fetch(endpoint.toString());
  if (!response.ok) {
    throw new Error(`Translate request failed with ${response.status}`);
  }

  const payload = await response.json();
  const translated = Array.isArray(payload?.[0])
    ? payload[0].map((part) => part?.[0] || "").join("")
    : "";

  translationCache.set(text, translated);
  return translated;
}

async function copyTranslations() {
  const text = translatedText.filter(Boolean).join("\n");
  if (!text) return;

  await navigator.clipboard.writeText(text);
  setStatus("已複製中文翻譯。");
}

function enableExportButtons() {
  const hasTranslations = translatedText.some(Boolean);
  copyButton.disabled = !hasTranslations;
  downloadBilingualButton.disabled = !hasTranslations;
  downloadTranslationButton.disabled = !hasTranslations;
}

function downloadTranslationFile(kind) {
  if (!translatedText.some(Boolean)) return;

  const html = kind === "bilingual"
    ? buildBilingualExportHtml()
    : buildTranslationOnlyExportHtml();
  const suffix = kind === "bilingual" ? "bilingual" : "zh";
  const filename = `${stripFileExtension(currentDocumentTitle || "translated-document")}.${suffix}.html`;

  downloadHtml(filename, html);
}

function buildBilingualExportHtml() {
  if (currentExportMode === "pdf") return buildPdfBilingualExportHtml();
  return buildDocumentBilingualExportHtml();
}

function buildPdfBilingualExportHtml() {
  const pageHtml = renderedPages.map((page) => {
    const canvas = page.pageNode.querySelector("canvas");
    const imageUrl = canvas.toDataURL("image/png");
    const pageRecords = exportRecords.filter((record) => record.pageNumber === page.pageNumber);
    const overlays = pageRecords.map((record) => `
      <div class="overlay" style="left:${record.left}px;top:${record.top}px;max-width:${record.maxWidth || "220px"};font-size:${record.fontSize || "12px"}">
        ${escapeHtml(record.translation || "")}
      </div>
    `).join("");

    return `
      <section class="pdfPage">
        <div class="pageLabel">第 ${page.pageNumber} 頁</div>
        <div class="pageSurface" style="width:${canvas.width}px;height:${canvas.height}px">
          <img src="${imageUrl}" alt="Page ${page.pageNumber}">
          ${overlays}
        </div>
      </section>
    `;
  }).join("");

  return wrapExportHtml("雙語對照", `
    <style>
      .pdfPage{margin:0 auto 24px;width:max-content}
      .pageLabel{margin:0 0 8px;color:#475569;font-weight:700}
      .pageSurface{position:relative;background:#fff;box-shadow:0 10px 30px rgba(15,23,42,.14)}
      .pageSurface img{display:block;width:100%;height:100%}
      .overlay{position:absolute;padding:2px 5px;border-left:3px solid #0f766e;border-radius:4px;background:rgba(240,253,250,.92);color:#14532d;line-height:1.35;overflow-wrap:anywhere}
    </style>
    ${pageHtml}
  `);
}

function buildDocumentBilingualExportHtml() {
  const rows = exportRecords.map((record) => `
    <article class="pair">
      <div class="source">${escapeHtml(record.source || "")}</div>
      <div class="translation">${escapeHtml(record.translation || "")}</div>
    </article>
  `).join("");

  return wrapExportHtml("雙語對照", `
    <style>
      .document{border:1px solid #d8e0ea;border-radius:8px;overflow:hidden;background:#fff}
      .pair{display:grid;grid-template-columns:1fr 1fr;border-top:1px solid #edf2f7}
      .pair:first-child{border-top:0}
      .source,.translation{padding:14px;line-height:1.75;overflow-wrap:anywhere}
      .source{color:#1f2937}
      .translation{border-left:3px solid #0f766e;background:rgba(15,118,110,.07);color:#14532d}
      @media(max-width:760px){.pair{grid-template-columns:1fr}.translation{border-left:0;border-top:3px solid #0f766e}}
    </style>
    <section class="document">${rows}</section>
  `);
}

function buildTranslationOnlyExportHtml() {
  const paragraphs = exportRecords.map((record) => `
    <p>${escapeHtml(record.translation || "")}</p>
  `).join("");

  return wrapExportHtml("中文譯文", `
    <style>
      .translationOnly{max-width:820px;margin:0 auto;padding:24px;border:1px solid #d8e0ea;border-radius:8px;background:#fff}
      .translationOnly p{margin:0 0 1em;line-height:1.9;color:#172033}
    </style>
    <article class="translationOnly">${paragraphs}</article>
  `);
}

function wrapExportHtml(label, body) {
  const title = `${stripFileExtension(currentDocumentTitle || "Translated Document")} - ${label}`;

  return `<!doctype html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;padding:28px;background:#eef2f7;color:#172033;font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
    header{max-width:1120px;margin:0 auto 20px}
    h1{margin:0;font-size:24px;line-height:1.3}
    .meta{margin-top:6px;color:#64748b}
    main{max-width:1120px;margin:0 auto}
    @media print{body{background:#fff;padding:0}.pdfPage{break-after:page}.pageSurface{box-shadow:none}}
  </style>
  ${body.match(/<style>[\s\S]*?<\/style>/)?.[0] || ""}
</head>
<body>
  <header>
    <h1>${escapeHtml(title)}</h1>
    <div class="meta">由沉浸式英文翻譯助手產生</div>
  </header>
  <main>${body.replace(/<style>[\s\S]*?<\/style>/, "")}</main>
</body>
</html>`;
}

function downloadHtml(filename, html) {
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function clearAll() {
  selectedFile = null;
  renderedPages = [];
  translatedText = [];
  exportRecords = [];
  currentDocumentTitle = "";
  currentExportMode = "";
  input.value = "";
  fileMeta.textContent = "尚未選擇文件";
  results.textContent = "";
  setStatus("請先選擇一份文件。");
  translateButton.disabled = true;
  copyButton.disabled = true;
  downloadBilingualButton.disabled = true;
  downloadTranslationButton.disabled = true;
  clearButton.disabled = true;
}

function isUsefulEnglishText(text) {
  if (text.length < 14) return false;
  if (!/[A-Za-z]{3,}/.test(text)) return false;
  if (/^(doi|issn|isbn|http|www)\b/i.test(text)) return false;

  const latinChars = (text.match(/[A-Za-z]/g) || []).length;
  const cjkChars = (text.match(/[\u3400-\u9FFF]/g) || []).length;
  return latinChars > cjkChars * 2;
}

function normalizeText(text) {
  return text.replace(/\s+/g, " ").trim();
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function isPdfFile(file) {
  return file.type === "application/pdf" || getFileExtension(file.name) === "pdf";
}

function getFileExtension(fileName) {
  return (fileName.split(".").pop() || "").toLowerCase();
}

function stripFileExtension(fileName) {
  return fileName.replace(/\.[^/.]+$/, "");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function setStatus(message) {
  statusNode.textContent = message;
}
