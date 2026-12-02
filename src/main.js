// All dependencies are loaded from local files when available.
// Online CDN fallback keeps the unbuilt site usable until libraries are vendored.
async function tryImport(local, remote) {
  try { return { module: await import(local), local: true }; }
  catch (error) {
    console.warn(`Local library not available (${local}); using pinned CDN fallback.`, error);
    return { module: await import(remote), local: false };
  }
}
function loadGlobal(local, remote, globalName) {
  return new Promise((resolve, reject) => {
    function inject(url, fallback) {
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => {
        if (window[globalName]) resolve(window[globalName]);
        else if (fallback) inject(remote, false);
        else reject(new Error(`${globalName} was not initialized.`));
      };
      script.onerror = () => {
        script.remove();
        if (fallback) inject(remote, false);
        else reject(new Error(`Could not load ${globalName}.`));
      };
      document.head.append(script);
    }
    inject(local, true);
  });
}
const [{ module: pdfjsLib, local: localPdfJs }, PDFLib, Sortable] = await Promise.all([
  tryImport('./../vendor/pdf.min.mjs', 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs'),
  loadGlobal('./vendor/pdf-lib.min.js', 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js', 'PDFLib'),
  loadGlobal('./vendor/Sortable.min.js', 'https://cdn.jsdelivr.net/npm/sortablejs@1.15.7/Sortable.min.js', 'Sortable')
]);
const { PDFDocument, degrees } = PDFLib;
pdfjsLib.GlobalWorkerOptions.workerSrc = localPdfJs
  ? new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href
  : 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs';

const $ = (id) => document.getElementById(id);
const files = new Map();
let activeId = null;
let selected = new Set();
let outputSelected = new Set();
let lastOutputSelected = null;
let lastSelected = null;
let output = [];
let history = [];
let future = [];
let generating = false;
let adding = false;
let thumbnailObserver;
let toastTimer;
let dragDepth = 0;
let nextId = 1;

const id = () => `item-${nextId++}`;
const basename = (name) => name.replace(/\.pdf$/i, '');
const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp)$/i;
const isImage = (file) => IMAGE_EXTENSIONS.test(file.name) || ['image/jpeg', 'image/png', 'image/webp'].includes(file.type);

// Convert an image into a single-page PDF in memory, using its original pixel
// dimensions as the page dimensions. WebP is converted to PNG via canvas.
async function imageAsPdf(file) {
  const pdfDocument = await PDFDocument.create();
  let image;
  const data = new Uint8Array(await file.arrayBuffer());
  if (file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name)) {
    image = await pdfDocument.embedJpg(data);
  } else if (file.type === 'image/png' || /\.png$/i.test(file.name)) {
    image = await pdfDocument.embedPng(data);
  } else {
    const bitmap = await createImageBitmap(file);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      canvas.getContext('2d').drawImage(bitmap, 0, 0);
      const png = await new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Image conversion failed.')), 'image/png'));
      image = await pdfDocument.embedPng(new Uint8Array(await png.arrayBuffer()));
    } finally { bitmap.close(); }
  }
  // PDF viewers have practical page-size limits (usually 14,400 points).
  const fit = Math.min(1, 14400 / Math.max(image.width, image.height));
  const page = pdfDocument.addPage([image.width * fit, image.height * fit]);
  page.drawImage(image, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  return new Uint8Array(await pdfDocument.save());
}

function toast(message, error = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 4200);
}

function saveHistory() {
  history.push(output.map((item) => ({ ...item })));
  if (history.length > 80) history.shift();
  future = [];
}

function updateOutput(next, { remember = true } = {}) {
  if (remember) saveHistory();
  output = next;
  syncOutputSelection();
  renderOutput();
}

function undo() {
  if (!history.length || generating) return;
  future.push(output.map((item) => ({ ...item })));
  output = history.pop();
  syncOutputSelection();
  renderOutput();
}

function redo() {
  if (!future.length || generating) return;
  history.push(output.map((item) => ({ ...item })));
  output = future.pop();
  syncOutputSelection();
  renderOutput();
}

function renderFiles() {
  const list = $('file-list');
  list.replaceChildren();
  $('source-empty').hidden = files.size > 0;
  list.hidden = files.size === 0;
  $('file-count').textContent = String(files.size);
  for (const file of files.values()) {
    const el = document.createElement('div');
    el.className = `file-item${activeId === file.id ? ' active' : ''}`;
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', `View ${file.name}`);
    const icon = document.createElement('div');
    icon.className = 'file-icon';
    icon.textContent = file.kind === 'image' ? 'IMG' : 'PDF';
    const info = document.createElement('div');
    info.className = 'file-details';
    const name = document.createElement('strong');
    name.className = 'file-name';
    name.textContent = file.name;
    name.title = file.name;
    const count = document.createElement('span');
    count.className = 'file-pages';
    count.textContent = `${file.pageCount} ${file.pageCount === 1 ? 'page' : 'pages'}`;
    info.append(name, count);
    const remove = document.createElement('button');
    remove.className = 'file-remove';
    remove.type = 'button';
    remove.textContent = '×';
    remove.title = `Remove ${file.name}`;
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.addEventListener('pointerdown', (event) => event.stopPropagation());
    remove.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); removeFile(file.id); });
    el.append(icon, info, remove);
    el.addEventListener('click', () => activateFile(file.id));
    el.addEventListener('keydown', (event) => {
      if (event.target === el && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault(); activateFile(file.id);
      }
    });
    list.append(el);
  }
}

function removeFile(fileId) {
  const file = files.get(fileId);
  if (!file || generating) return;
  const affected = output.filter((page) => page.fileId === fileId).length;
  if (affected && !window.confirm(`Remove "${file.name}"? This also removes ${affected} page(s) from your output.`)) return;

  // Remove the source before rendering dependent UI. A removed PDF must not
  // remain reachable through undo/redo snapshots.
  files.delete(fileId);
  const withoutFile = (pages) => pages.filter((page) => page.fileId !== fileId);
  const nextOutput = withoutFile(output);
  history = history.map(withoutFile);
  future = future.map(withoutFile);
  if (affected) future = [];
  output = nextOutput;
  syncOutputSelection();

  if (activeId === fileId) {
    activeId = files.keys().next().value ?? null;
    selected.clear();
    lastSelected = null;
  }
  renderFiles();
  renderPages();
  renderOutput();

  // Destroy after detaching references, so PDF.js cleanup cannot interrupt UI.
  Promise.resolve().then(() => file.pdf.destroy()).catch((error) => {
    console.warn('PDF cleanup failed:', error);
  });
  toast(`Removed ${file.name}.`);
}

async function addFiles(fileList) {
  if (adding || generating) return;
  const candidates = [...fileList];
  if (!candidates.length) return;
  adding = true;
  $('add-file').disabled = true;
  let success = 0;
  try {
    for (const raw of candidates) {
      const image = isImage(raw);
      if (!image && raw.type !== 'application/pdf' && !raw.name.toLowerCase().endsWith('.pdf')) {
        toast(`Skipped ${raw.name}: unsupported file type.`, true);
        continue;
      }
      try {
        const bytes = image ? await imageAsPdf(raw) : new Uint8Array(await raw.arrayBuffer());
        const loadingTask = pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false });
        const pdf = await loadingTask.promise;
        const item = { id: id(), name: raw.name, kind: image ? 'image' : 'pdf', bytes, pdf, pageCount: pdf.numPages, thumbs: new Map(), loadingThumbs: new Map() };
        files.set(item.id, item);
        success++;
        if (!activeId) activeId = item.id;
        renderFiles();
        if (activeId === item.id) renderPages();
      } catch (error) {
        console.warn('Unable to read PDF:', error);
        toast(`Could not open ${raw.name}. The file may be damaged or unsupported.`, true);
      }
    }
    if (success) toast(`Added ${success} ${success === 1 ? 'file' : 'files'}.`);
  } finally {
    adding = false;
    $('add-file').disabled = false;
    $('file-input').value = '';
  }
}

function activateFile(fileId) {
  if (!files.has(fileId) || activeId === fileId) return;
  activeId = fileId;
  selected.clear();
  lastSelected = null;
  renderFiles();
  renderPages();
}

async function ensureThumb(file, pageNum) {
  if (file.thumbs.has(pageNum)) return file.thumbs.get(pageNum);
  if (file.loadingThumbs.has(pageNum)) return file.loadingThumbs.get(pageNum);
  const task = (async () => {
    const page = await file.pdf.getPage(pageNum);
    const unscaled = page.getViewport({ scale: 1 });
    const scale = Math.min(1.5, 240 / unscaled.width, 320 / unscaled.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const context = canvas.getContext('2d', { alpha: false });
    await page.render({ canvasContext: context, canvas, viewport }).promise;
    const url = canvas.toDataURL('image/jpeg', .82);
    page.cleanup();
    file.thumbs.set(pageNum, url);
    return url;
  })();
  file.loadingThumbs.set(pageNum, task);
  try { return await task; }
  finally { file.loadingThumbs.delete(pageNum); }
}

function thumbnailInto(fileId, pageNum, holder) {
  const file = files.get(fileId);
  if (!file) return;
  if (file.thumbs.has(pageNum)) {
    setThumb(holder, file.thumbs.get(pageNum));
    return;
  }
  holder.innerHTML = '<div class="loading-shape" aria-hidden="true"></div>';
  ensureThumb(file, pageNum).then((url) => {
    if (holder.isConnected && files.has(fileId) && holder.dataset.pageKey === `${fileId}:${pageNum}`) setThumb(holder, url);
  }).catch((error) => {
    console.warn('Thumbnail render failed:', error);
    if (holder.isConnected) holder.textContent = 'Preview unavailable';
  });
}

function setThumb(holder, url) {
  const image = document.createElement('img');
  image.src = url;
  image.alt = '';
  image.draggable = false;
  holder.replaceChildren(image);
}

function renderPages() {
  thumbnailObserver?.disconnect();
  const grid = $('page-grid');
  grid.replaceChildren();
  const file = files.get(activeId);
  $('pages-empty').hidden = !!file;
  grid.hidden = !file;
  $('pages-toolbar').hidden = !file;
  $('pages-actions').hidden = !file;
  $('active-file-name').textContent = file ? file.name : 'Select a PDF to browse';
  $('pages-meta').textContent = file ? `${file.pageCount} pages` : '';
  if (!file) return;
  thumbnailObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        const holder = entry.target;
        thumbnailObserver.unobserve(holder);
        thumbnailInto(file.id, Number(holder.dataset.page), holder);
      }
    }
  }, { root: grid, rootMargin: '250px' });
  for (let page = 1; page <= file.pageCount; page++) {
    const el = document.createElement('div');
    el.className = 'page-card';
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-label', `Select page ${page}`);
    el.dataset.page = String(page);
    const check = document.createElement('span');
    check.className = 'selected-check';
    check.textContent = '✓';
    const preview = document.createElement('div');
    preview.className = 'page-preview';
    preview.dataset.pageKey = `${file.id}:${page}`;
    preview.dataset.page = String(page);
    const number = document.createElement('span');
    number.className = 'page-number';
    number.textContent = `Page ${page}`;
    const enlarge = document.createElement('button');
    enlarge.type = 'button';
    enlarge.className = 'preview-button';
    enlarge.textContent = '⤢ Preview';
    enlarge.setAttribute('aria-label', `Preview page ${page}`);
    enlarge.addEventListener('click', (event) => { event.stopPropagation(); showPreview(file.id, page); });
    el.append(check, preview, number, enlarge);
    el.addEventListener('click', (event) => toggleSelection(page, event.shiftKey));
    el.addEventListener('keydown', (event) => {
      if (event.target === el && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault(); toggleSelection(page, event.shiftKey);
      }
    });
    grid.append(el);
    thumbnailObserver.observe(preview);
  }
  refreshSelection();
}

function toggleSelection(page, range = false) {
  if (range && lastSelected !== null) {
    const [low, high] = [lastSelected, page].sort((a,b) => a - b);
    for (let p = low; p <= high; p++) selected.add(p);
  } else if (selected.has(page)) selected.delete(page);
  else selected.add(page);
  lastSelected = page;
  refreshSelection();
}

function refreshSelection() {
  const count = selected.size;
  $('selection-count').textContent = `${count} selected`;
  $('add-start').disabled = !count;
  $('add-end').disabled = !count;
  $('add-description').textContent = count ? `${count} ${count === 1 ? 'page' : 'pages'} ready to add` : 'Select pages to add them to the output';
  for (const card of $('page-grid').children) {
    const isSelected = selected.has(Number(card.dataset.page));
    card.classList.toggle('selected', isSelected);
    card.setAttribute('aria-pressed', String(isSelected));
  }
}

function addSelected(position) {
  if (!selected.size || !activeId || generating) return;
  const additions = [...selected].sort((a, b) => a - b).map((pageNum) => ({ id: id(), fileId: activeId, pageNum, rotation: 0 }));
  updateOutput(position === 'start' ? [...additions, ...output] : [...output, ...additions]);
  selected.clear();
  lastSelected = null;
  refreshSelection();
  toast(`Added ${additions.length} ${additions.length === 1 ? 'page' : 'pages'} to the ${position}.`);
}

function syncOutputSelection() {
  const validIds = new Set(output.map((page) => page.id));
  outputSelected = new Set([...outputSelected].filter((pageId) => validIds.has(pageId)));
  if (lastOutputSelected && !validIds.has(lastOutputSelected)) lastOutputSelected = null;
}

function toggleOutputSelection(itemId, range = false) {
  const index = output.findIndex((page) => page.id === itemId);
  const anchor = output.findIndex((page) => page.id === lastOutputSelected);
  if (range && anchor !== -1 && index !== -1) {
    for (let i = Math.min(anchor, index); i <= Math.max(anchor, index); i++) outputSelected.add(output[i].id);
  } else if (outputSelected.has(itemId)) outputSelected.delete(itemId);
  else outputSelected.add(itemId);
  lastOutputSelected = itemId;
  refreshOutputSelection();
}

function refreshOutputSelection() {
  $('output-selection-count').textContent = `${outputSelected.size} selected`;
  $('output-select-all').disabled = !output.length || generating;
  $('output-deselect').disabled = !outputSelected.size || generating;
  $('remove-selected').disabled = !outputSelected.size || generating;
  $('rotate-selected').disabled = !outputSelected.size || generating;
  for (const card of $('output-strip').children) {
    const checked = outputSelected.has(card.dataset.itemId);
    card.classList.toggle('selected', checked);
    const checkbox = card.querySelector('.output-select');
    if (checkbox) checkbox.checked = checked;
  }
}

function removeOutputSelected() {
  if (!outputSelected.size || generating) return;
  const count = outputSelected.size;
  updateOutput(output.filter((page) => !outputSelected.has(page.id)));
  outputSelected.clear();
  lastOutputSelected = null;
  refreshOutputSelection();
  toast(`Removed ${count} ${count === 1 ? 'page' : 'pages'} from output.`);
}

function rotateOutputSelected() {
  if (!outputSelected.size || generating) return;
  const count = outputSelected.size;
  updateOutput(output.map((page) => outputSelected.has(page.id)
    ? { ...page, rotation: ((page.rotation || 0) + 90) % 360 }
    : page));
  toast(`Rotated ${count} ${count === 1 ? 'page' : 'pages'} 90° clockwise.`);
}

function applyThumbRotation(holder, angle) {
  holder.classList.toggle('is-sideways', angle === 90 || angle === 270);
  const img = holder.querySelector('img');
  if (!img) return;
  img.style.transform = `rotate(${angle}deg)`;
  if (angle === 90 || angle === 270) {
    // Swap fitted image dimensions so the rotated page stays inside the thumbnail.
    img.style.width = `${holder.clientHeight}px`;
    img.style.height = `${holder.clientWidth}px`;
  }
}

function renderOutput() {
  const strip = $('output-strip');
  strip.replaceChildren();
  $('output-empty').hidden = output.length > 0;
  $('output-count').textContent = `${output.length} ${output.length === 1 ? 'page' : 'pages'}`;
  $('undo').disabled = !history.length || generating;
  $('redo').disabled = !future.length || generating;
  $('clear-output').disabled = !output.length || generating;
  $('generate').disabled = !output.length || generating;
  output.forEach((item, index) => {
    const file = files.get(item.fileId);
    if (!file) return;
    const card = document.createElement('div');
    card.className = 'output-card';
    card.dataset.itemId = item.id;
    card.tabIndex = 0;
    card.setAttribute('aria-label', `Output page ${index + 1}, ${file.name} page ${item.pageNum}. Drag to reorder; use checkbox to select.`);
    const position = document.createElement('span');
    position.className = 'output-position';
    position.textContent = String(index + 1);
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'output-select';
    checkbox.checked = outputSelected.has(item.id);
    checkbox.title = `Select output page ${index + 1}`;
    checkbox.setAttribute('aria-label', checkbox.title);
    checkbox.addEventListener('pointerdown', (event) => event.stopPropagation());
    checkbox.addEventListener('click', (event) => {
      event.stopPropagation();
      if (generating) { event.preventDefault(); return; }
      toggleOutputSelection(item.id, event.shiftKey);
    });
    const thumb = document.createElement('div');
    thumb.className = 'page-preview';
    thumb.dataset.pageKey = `${item.fileId}:${item.pageNum}`;
    const label = document.createElement('span');
    label.className = 'output-label';
    label.textContent = file.name;
    label.title = file.name;
    const number = document.createElement('span');
    number.className = 'output-page-label';
    number.textContent = `Page ${item.pageNum}${item.rotation ? ` · ${item.rotation}°` : ''}`;
    card.append(position, checkbox, thumb, label, number);
    card.addEventListener('click', (event) => {
      if (event.target === checkbox || generating) return;
      toggleOutputSelection(item.id, event.shiftKey);
    });
    card.addEventListener('keydown', (event) => {
      if (event.target === card && (event.key === 'Enter' || event.key === ' ')) {
        event.preventDefault(); toggleOutputSelection(item.id, event.shiftKey);
      }
    });
    card.addEventListener('dblclick', (event) => {
      if (event.target !== checkbox) showPreview(item.fileId, item.pageNum, item.rotation || 0);
    });
    strip.append(card);
    thumbnailInto(item.fileId, item.pageNum, thumb);
    const rotation = item.rotation || 0;
    if (rotation) {
      const observer = new MutationObserver(() => {
        if (thumb.querySelector('img')) { applyThumbRotation(thumb, rotation); observer.disconnect(); }
      });
      observer.observe(thumb, { childList: true });
      if (thumb.querySelector('img')) { applyThumbRotation(thumb, rotation); observer.disconnect(); }
    }
  });
  refreshOutputSelection();
}

async function showPreview(fileId, pageNum, rotation = 0) {
  const file = files.get(fileId);
  if (!file) return;
  const dialog = $('preview-dialog');
  $('preview-title').textContent = `${file.name} · Page ${pageNum}`;
  $('preview-content').textContent = 'Rendering page…';
  dialog.showModal();
  try {
    const page = await file.pdf.getPage(pageNum);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({
      scale: Math.min(2, 1000 / base.width, 1300 / base.height),
      rotation: (base.rotation + rotation) % 360
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), canvas, viewport }).promise;
    page.cleanup();
    if (dialog.open) $('preview-content').replaceChildren(canvas);
  } catch (error) {
    console.warn(error);
    if (dialog.open) $('preview-content').textContent = 'Unable to preview this page.';
  }
}

async function generate() {
  if (!output.length || generating) return;
  const name = basename($('output-filename').value.trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')) || 'Combined PDF';
  const snapshot = output.slice();
  generating = true;
  $('generate-text').textContent = 'Generating…';
  renderOutput();
  try {
    const result = await PDFDocument.create();
    const sources = new Map();
    for (const item of snapshot) {
      if (!sources.has(item.fileId)) {
        const file = files.get(item.fileId);
        if (!file) throw new Error('A source PDF was removed.');
        sources.set(item.fileId, await PDFDocument.load(file.bytes, { ignoreEncryption: false }));
      }
      const [page] = await result.copyPages(sources.get(item.fileId), [item.pageNum - 1]);
      const originalAngle = page.getRotation().angle;
      page.setRotation(degrees(((originalAngle + (item.rotation || 0)) % 360 + 360) % 360));
      result.addPage(page);
    }
    const bytes = await result.save();
    const blob = new Blob([bytes], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.pdf`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast(`Generated ${name}.pdf with ${snapshot.length} pages.`);
  } catch (error) {
    console.error('Could not generate PDF:', error);
    toast(`Unable to generate PDF: ${error.message || 'unknown error'}`, true);
  } finally {
    generating = false;
    $('generate-text').textContent = 'Generate PDF';
    renderOutput();
  }
}

const sortable = Sortable.create($('output-strip'), {
  animation: 170,
  direction: 'horizontal',
  scroll: true,
  scrollSensitivity: 55,
  scrollSpeed: 14,
  ghostClass: 'sortable-ghost',
  chosenClass: 'sortable-chosen',
  filter: '.output-select',
  preventOnFilter: false,
  onEnd(event) {
    if (event.oldIndex == null || event.newIndex == null || event.oldIndex === event.newIndex || generating) return;
    const reordered = output.slice();
    const [item] = reordered.splice(event.oldIndex, 1);
    reordered.splice(event.newIndex, 0, item);
    updateOutput(reordered);
  }
});

$('add-file').addEventListener('click', () => $('file-input').click());
$('file-input').addEventListener('change', (event) => addFiles(event.target.files));
$('select-all').addEventListener('click', () => {
  const file = files.get(activeId);
  if (!file) return;
  selected = new Set(Array.from({ length: file.pageCount }, (_, i) => i + 1));
  lastSelected = null;
  refreshSelection();
});
$('clear-selection').addEventListener('click', () => { selected.clear(); lastSelected = null; refreshSelection(); });
$('add-start').addEventListener('click', () => addSelected('start'));
$('add-end').addEventListener('click', () => addSelected('end'));
$('output-select-all').addEventListener('click', () => {
  outputSelected = new Set(output.map((page) => page.id));
  refreshOutputSelection();
});
$('output-deselect').addEventListener('click', () => {
  outputSelected.clear(); lastOutputSelected = null; refreshOutputSelection();
});
$('remove-selected').addEventListener('click', removeOutputSelected);
$('rotate-selected').addEventListener('click', rotateOutputSelected);
$('undo').addEventListener('click', undo);
$('redo').addEventListener('click', redo);
$('clear-output').addEventListener('click', () => {
  if (!output.length || generating) return;
  if (window.confirm(`Clear all ${output.length} pages from the output? You can undo this action.`)) updateOutput([]);
});
$('generate').addEventListener('click', generate);
$('close-preview').addEventListener('click', () => $('preview-dialog').close());
$('preview-dialog').addEventListener('click', (event) => { if (event.target === $('preview-dialog')) $('preview-dialog').close(); });
document.addEventListener('keydown', (event) => {
  if (event.target.matches('input,textarea,[contenteditable="true"]')) return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    if (event.shiftKey) redo(); else undo();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
    event.preventDefault(); redo();
  }
});

function hasFileTransfer(event) {
  return [...(event.dataTransfer?.types || [])].includes('Files');
}
document.addEventListener('dragenter', (event) => {
  if (!hasFileTransfer(event)) return;
  event.preventDefault();
  dragDepth++;
  $('drop-overlay').hidden = false;
});
document.addEventListener('dragover', (event) => {
  if (!hasFileTransfer(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('dragleave', (event) => {
  if (!hasFileTransfer(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop-overlay').hidden = true;
});
document.addEventListener('drop', (event) => {
  if (!hasFileTransfer(event)) return;
  event.preventDefault();
  dragDepth = 0;
  $('drop-overlay').hidden = true;
  addFiles(event.dataTransfer.files);
});
window.addEventListener('blur', () => { dragDepth = 0; $('drop-overlay').hidden = true; });

renderFiles();
renderPages();
renderOutput();
