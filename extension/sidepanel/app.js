/**
 * sidepanel/app.js — Ultra-minimal video preview + board picker + save
 */

const $ = (id) => document.getElementById(id);

const state = {
  boards: [], // Fetched from logged-in Pinterest session
  selectedBoardName: '',
  candidates: [],
  selectedKey: null,
  dropdownOpen: false,
  saving: false,
};

function getSelected() {
  return state.candidates.find((c) => c.key === state.selectedKey) || state.candidates[0] || null;
}

function pickInitialBoard(boards, savedName) {
  if (!boards.length) return '';
  if (savedName) {
    const exact = boards.find((b) => b.name.toLowerCase() === savedName.toLowerCase());
    if (exact) return exact.name;
  }
  const uiux = boards.find((b) => b.name.toLowerCase().includes('ui/ux'));
  return uiux ? uiux.name : boards[0].name;
}

function renderCandidates() {
  const listEl = $('candidateList');
  const show = state.candidates.length > 1;
  listEl.hidden = !show;
  if (!show) return;

  listEl.innerHTML = '';
  for (const item of state.candidates) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `cand-item${item.key === state.selectedKey ? ' selected' : ''}`;

    const img = document.createElement('img');
    img.className = 'cand-thumb';
    img.src = item.posterUrl || '';
    img.alt = '';

    btn.appendChild(img);
    btn.addEventListener('click', () => {
      state.selectedKey = item.key;
      renderCandidates();
      renderComposer();
    });
    listEl.appendChild(btn);
  }
}

function renderBoardField() {
  const field = $('boardField');
  // If we couldn't fetch Pinterest boards, hide the input completely and show only the Save button
  if (!state.boards.length) {
    field.hidden = true;
    return;
  }
  field.hidden = false;
  if (!state.selectedBoardName) {
    state.selectedBoardName = pickInitialBoard(state.boards, '');
  }
  if (document.activeElement !== $('boardInput')) {
    $('boardInput').value = state.selectedBoardName;
  }
  renderBoardDropdown($('boardInput').value);
}

function renderBoardDropdown(filterText = '') {
  const dropdown = $('boardDropdown');
  const q = filterText.trim().toLowerCase();
  const isExactSelected = q === state.selectedBoardName.toLowerCase();
  const list = !q || isExactSelected
    ? state.boards
    : state.boards.filter((b) => b.name.toLowerCase().includes(q));

  dropdown.innerHTML = '';
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'board-empty';
    empty.textContent = '无匹配画板';
    dropdown.appendChild(empty);
    return;
  }

  for (const b of list) {
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = `board-option${b.name === state.selectedBoardName ? ' selected' : ''}`;
    opt.textContent = b.name;
    opt.addEventListener('mousedown', (e) => {
      // mousedown fires before input blur
      e.preventDefault();
      state.selectedBoardName = b.name;
      $('boardInput').value = b.name;
      closeDropdown();
      chrome.runtime.sendMessage({
        type: 'SAVE_SETTINGS',
        settings: { webBoardName: b.name },
      });
    });
    dropdown.appendChild(opt);
  }
}

function openDropdown() {
  if (!state.boards.length) return;
  state.dropdownOpen = true;
  $('boardField').classList.add('open');
  $('boardDropdown').hidden = false;
  renderBoardDropdown($('boardInput').value);
}

function closeDropdown() {
  state.dropdownOpen = false;
  $('boardField').classList.remove('open');
  $('boardDropdown').hidden = true;
  if (state.selectedBoardName) {
    $('boardInput').value = state.selectedBoardName;
  }
}

function renderComposer() {
  const item = getSelected();
  if (!item || !item.mp4Url) {
    $('composerSection').hidden = true;
    $('emptyState').hidden = false;
    $('emptyTitle').textContent = '未检测到视频';
    return;
  }

  $('emptyState').hidden = true;
  $('composerSection').hidden = false;

  const video = $('videoPlayer');
  if (video.dataset.src !== item.mp4Url) {
    video.dataset.src = item.mp4Url;
    video.poster = item.posterUrl || '';
    video.src = item.mp4Url;
    video.load();
  }

  renderBoardField();

  const btn = $('btnPrimarySave');
  btn.disabled = state.saving;
  btn.textContent = state.saving ? '打开 Pinterest…' : '保存视频';
}

async function scanCurrentTab() {
  const res = await chrome.runtime.sendMessage({ type: 'SCAN_ACTIVE_TAB' });
  if (!res?.ok || res.notX || !res.scan?.candidates?.length) {
    state.candidates = [];
    state.selectedKey = null;
    $('candidateList').hidden = true;
    $('composerSection').hidden = true;
    $('emptyState').hidden = false;
    $('emptyTitle').textContent = '未检测到视频';
    return;
  }

  // Only keep playable MP4 videos
  state.candidates = res.scan.candidates.filter((c) => Boolean(c.mp4Url));
  if (!state.candidates.length) {
    $('candidateList').hidden = true;
    $('composerSection').hidden = true;
    $('emptyState').hidden = false;
    $('emptyTitle').textContent = '未检测到视频';
    return;
  }

  if (!state.selectedKey || !state.candidates.some((c) => c.key === state.selectedKey)) {
    state.selectedKey = state.candidates[0].key;
  }

  renderCandidates();
  renderComposer();
}

async function refreshPinterestBoards(savedBoardName = '') {
  const res = await chrome.runtime.sendMessage({ type: 'FETCH_WEB_BOARDS' });
  const fresh = res?.ok && Array.isArray(res.boards) ? res.boards : [];
  if (fresh.length > 0) {
    state.boards = fresh;
    state.selectedBoardName = pickInitialBoard(fresh, state.selectedBoardName || savedBoardName);
    renderBoardField();
  }
}

async function handleSave() {
  const item = getSelected();
  if (!item || !item.mp4Url || state.saving) return;

  state.saving = true;
  renderComposer();

  try {
    await chrome.runtime.sendMessage({
      type: 'START_SAVE',
      payload: {
        mediaKey: item.mediaKey,
        tweetId: item.tweetId,
        mediaIndex: item.mediaIndex,
        tweetUrl: item.tweetUrl,
        authorHandle: item.authorHandle,
        credits: item.credits,
        text: item.text,
        posterUrl: item.posterUrl,
        mp4Url: item.mp4Url,
        boardName: state.boards.length ? state.selectedBoardName : '',
        saveKind: 'video',
        mode: 'web',
      },
    });
  } finally {
    setTimeout(() => {
      state.saving = false;
      renderComposer();
    }, 800);
  }
}

function bindEvents() {
  $('btnScan').addEventListener('click', () => {
    scanCurrentTab();
    refreshPinterestBoards();
  });

  $('btnPrimarySave').addEventListener('click', handleSave);

  const input = $('boardInput');
  input.addEventListener('focus', () => {
    input.select();
    openDropdown();
  });
  input.addEventListener('click', openDropdown);
  input.addEventListener('input', () => {
    if (!state.dropdownOpen) openDropdown();
    renderBoardDropdown(input.value);
  });
  input.addEventListener('blur', () => {
    setTimeout(closeDropdown, 120);
  });

  chrome.tabs?.onActivated?.addListener(scanCurrentTab);
  chrome.tabs?.onUpdated?.addListener((_id, info) => {
    if (info.status === 'complete') scanCurrentTab();
  });
}

async function init() {
  bindEvents();
  const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  const savedBoardName = res?.settings?.webBoardName || '';
  if (res?.ok && Array.isArray(res.webBoards) && res.webBoards.length > 0) {
    state.boards = res.webBoards;
    state.selectedBoardName = pickInitialBoard(state.boards, savedBoardName);
  }

  await scanCurrentTab();
  // Quietly refresh user's live Pinterest boards in background
  refreshPinterestBoards(savedBoardName);
}

init();
