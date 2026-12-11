/**
 * pinterest-filler.js (ISOLATED world on pinterest.com/pin-creation-tool)
 * Quietly injects the MP4 file, fills metadata, and selects the chosen existing board
 * so the user only needs to click Publish.
 */
(() => {
  const params = new URLSearchParams(window.location.search);
  const jobId = params.get('tp_job');
  if (!jobId) return;

  if (window.__TO_PINTEREST_FILLER_RAN__ === jobId) return;
  window.__TO_PINTEREST_FILLER_RAN__ = jobId;

  function base64ToFile(base64, mimeType, fileName) {
    const binary = atob(base64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new File([bytes], fileName, { type: mimeType });
  }

  function waitForSelector(selector, timeoutMs = 15000) {
    return new Promise((resolve) => {
      const existing = document.querySelector(selector);
      if (existing) return resolve(existing);

      const observer = new MutationObserver(() => {
        const el = document.querySelector(selector);
        if (el) {
          observer.disconnect();
          resolve(el);
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });

      setTimeout(() => {
        observer.disconnect();
        resolve(document.querySelector(selector));
      }, timeoutMs);
    });
  }

  function setNativeValue(el, value) {
    if (!el || !value) return false;
    try {
      el.focus();
      if (el.isContentEditable) {
        document.execCommand('selectAll', false, null);
        document.execCommand('insertText', false, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      const proto = el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) {
        setter.call(el, value);
      } else {
        el.value = value;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return true;
    } catch {
      return false;
    }
  }

  async function trySelectExistingBoard(boardName) {
    if (!boardName) return false;
    const targetLower = boardName.trim().toLowerCase();

    const trigger =
      document.querySelector('[data-test-id="board-dropdown-select-button"]') ||
      document.querySelector('button[aria-label*="Board" i], button[aria-label*="画板"]');

    if (!trigger) return false;
    trigger.click();
    await new Promise((r) => setTimeout(r, 600));

    const candidates = Array.from(
      document.querySelectorAll('[data-test-id="board-row"], [role="option"], [role="menuitem"]')
    );
    for (const row of candidates) {
      const txt = (row.textContent || '').trim().toLowerCase();
      if (!txt || txt.includes('create board') || txt.includes('创建画板')) continue;
      if (txt === targetLower || txt.startsWith(targetLower)) {
        row.click();
        return true;
      }
    }
    document.body.click();
    return false;
  }

  async function run() {
    const res = await chrome.runtime.sendMessage({ type: 'GET_WEB_JOB', jobId });
    if (!res?.ok || !res.job) return;
    const job = res.job;

    const fileInput = await waitForSelector('input[type="file"]', 18000);
    if (!fileInput) return;

    const file = base64ToFile(job.fileBase64, job.fileMime, job.fileName);
    const dt = new DataTransfer();
    dt.items.add(file);
    fileInput.files = dt.files;
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    await new Promise((r) => setTimeout(r, 1400));

    const titleInput =
      document.querySelector('#storyboard-selector-title') ||
      document.querySelector('input[placeholder*="title" i], input[placeholder*="标题"]');
    if (titleInput) setNativeValue(titleInput, job.title);

    const descInput =
      document.querySelector('[data-test-id="storyboard-selector-description"] [contenteditable="true"]') ||
      document.querySelector('textarea[placeholder*="detail" i], textarea[placeholder*="描述"], textarea[placeholder*="说明"]');
    if (descInput) setNativeValue(descInput, job.description);

    const linkInput =
      document.querySelector('#WebsiteField') ||
      document.querySelector('input[type="url"], input[placeholder*="link" i], input[placeholder*="链接"]');
    if (linkInput) setNativeValue(linkInput, job.link);

    if (job.boardName) {
      await trySelectExistingBoard(job.boardName);
    }
  }

  run().catch(() => {});
})();
