/**
 * service-worker.js (MV3 Background Service Worker)
 * Owns download/upload lifecycle so tasks survive side-panel close or tab switch.
 * Supports:
 *   1. Pinterest API v5 (native video Pin upload to existing boards only)
 *   2. Pinterest Web Pin Creation Tool bridge (zero-config, hands off file + metadata)
 */

const DEFAULT_SETTINGS = {
  mode: 'web', // 'web' | 'api'
  apiBase: 'https://api.pinterest.com/v5',
  accessToken: '',
  defaultBoardQuery: 'UI/UX',
  selectedBoardId: '',
  selectedSectionId: '',
  webBoardName: 'UI/UX',
};

// In-memory store for pending web-builder uploads (cleared after consumption)
const pendingWebJobs = new Map();

async function getSettings() {
  const res = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(res.settings || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ settings: next });
  return next;
}

async function getTasks() {
  const res = await chrome.storage.local.get('tasks');
  return Array.isArray(res.tasks) ? res.tasks : [];
}

async function saveTasks(tasks) {
  const trimmed = tasks.slice(0, 40);
  await chrome.storage.local.set({ tasks: trimmed });
  chrome.runtime.sendMessage({ type: 'TASKS_UPDATED', tasks: trimmed }).catch(() => {});
  return trimmed;
}

async function upsertTask(task) {
  const tasks = await getTasks();
  const idx = tasks.findIndex((t) => t.id === task.id);
  const updated = { ...task, updatedAt: Date.now() };
  if (idx >= 0) {
    tasks[idx] = { ...tasks[idx], ...updated };
  } else {
    tasks.unshift(updated);
  }
  await saveTasks(tasks);
  return idx >= 0 ? tasks[idx] : updated;
}

async function getSavedHistory() {
  const res = await chrome.storage.local.get('savedHistory');
  return res.savedHistory || {};
}

async function recordSavedHistory(mediaKey, info) {
  if (!mediaKey) return;
  const history = await getSavedHistory();
  history[mediaKey] = { ...info, savedAt: Date.now() };
  await chrome.storage.local.set({ savedHistory: history });
}

function normalizeTitle(text, authorHandle) {
  const cleaned = (text || '').replace(/\s+/g, ' ').trim();
  if (cleaned) {
    return cleaned.length > 95 ? `${cleaned.slice(0, 94)}…` : cleaned;
  }
  return authorHandle ? `Interaction by @${authorHandle}` : 'X Video Reference';
}

function buildDescription(payload) {
  const lines = [];
  if (payload.text) {
    lines.push(payload.text.trim());
  }
  const attributionParts = [];
  if (payload.authorHandle) {
    attributionParts.push(`发布者: @${payload.authorHandle}`);
  }
  if (Array.isArray(payload.credits) && payload.credits.length > 0) {
    attributionParts.push(`提及作者: ${payload.credits.map((c) => `@${c}`).join(', ')}`);
  }
  if (payload.tweetUrl) {
    attributionParts.push(`原帖: ${payload.tweetUrl}`);
  }
  if (attributionParts.length > 0) {
    lines.push(attributionParts.join(' · '));
  }
  const joined = lines.join('\n\n');
  return joined.length > 780 ? `${joined.slice(0, 779)}…` : joined;
}

function computeSyndicationToken(tweetId) {
  return ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

function parseSyndicationMedia(tweetData, sourceKind = 'focal', sourceLabel = '') {
  if (!tweetData || !tweetData.id_str) return [];
  const tweetId = String(tweetData.id_str);
  const handle = tweetData.user?.screen_name || '';
  const name = tweetData.user?.name || handle;
  const text = (tweetData.text || '').replace(/https:\/\/t\.co\/\w+/g, '').replace(/\s+/g, ' ').trim();
  const tweetUrl = handle
    ? `https://x.com/${handle}/status/${tweetId}`
    : `https://x.com/i/status/${tweetId}`;

  const mediaDetails = Array.isArray(tweetData.mediaDetails) ? tweetData.mediaDetails : [];
  const videos = mediaDetails.filter((m) => m && (m.type === 'video' || m.type === 'animated_gif'));

  return videos.map((m, idx) => {
    const variants = (m.video_info?.variants || [])
      .filter((v) => v && v.content_type === 'video/mp4' && v.url)
      .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    const best = variants[0] || null;
    const multi = videos.length > 1;
    return {
      key: `${tweetId}:${idx}`,
      tweetId,
      mediaIndex: idx,
      mediaKey: m.media_key || `${tweetId}:${idx}`,
      mediaType: m.type,
      posterUrl: m.media_url_https || '',
      mp4Url: best ? best.url : '',
      hasMp4: Boolean(best?.url),
      durationMs: m.video_info?.duration_millis || null,
      aspectRatio: m.video_info?.aspect_ratio || null,
      authorHandle: handle,
      authorName: name,
      credits: [],
      text,
      tweetUrl,
      sourceKind,
      sourceLabel: sourceLabel || (multi ? `视频 ${idx + 1}/${videos.length}` : ''),
    };
  });
}

async function fetchTweetFromSyndication(tweetId) {
  try {
    const token = computeSyndicationToken(tweetId);
    const url = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(tweetId)}&lang=en&token=${encodeURIComponent(token)}`;
    const res = await fetch(url);
    if (!res.ok) return [];
    const data = await res.json();
    const items = parseSyndicationMedia(data, 'focal', '');
    if (data.quoted_tweet) {
      const qHandle = data.quoted_tweet.user?.screen_name || '';
      const qItems = parseSyndicationMedia(
        data.quoted_tweet,
        'quoted',
        qHandle ? `引用 @${qHandle}` : '引用原帖'
      );
      items.push(...qItems);
    }
    return items;
  } catch {
    return [];
  }
}

async function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function base64ToBlob(base64, mimeType) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

// ============================================================================
// Pinterest API v5 helpers (READ existing boards only; NEVER create boards)
// ============================================================================

async function pinterestApiFetch(path, options = {}, settingsOverride = null) {
  const settings = settingsOverride || (await getSettings());
  const token = (settings.accessToken || '').trim();
  if (!token) {
    throw new Error('未配置 Pinterest API Access Token');
  }
  const base = (settings.apiBase || DEFAULT_SETTINGS.apiBase).replace(/\/+$/, '');
  const url = `${base}${path}`;

  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });

  const rawText = await res.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = { message: rawText };
  }

  if (!res.ok) {
    const msg = data?.message || data?.error || `HTTP ${res.status}`;
    const err = new Error(`Pinterest API 错误 (${res.status}): ${msg}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

async function fetchWebBoards() {
  try {
    const dataParam = JSON.stringify({
      options: {
        filter: 'all',
        field_set_key: 'board_picker',
      },
      context: {},
    });
    const url = `https://www.pinterest.com/resource/BoardPickerBoardsResource/get/?source_url=%2Fpin-creation-tool%2F&data=${encodeURIComponent(dataParam)}`;
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        Accept: 'application/json, text/javascript, */*; q=0.01',
      },
    });
    if (!res.ok) return [];
    const json = await res.json();
    const raw = json?.resource_response?.data;
    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw?.all_boards)
        ? raw.all_boards
        : [];

    const seen = new Set();
    const boards = [];
    for (const b of list) {
      if (!b || !b.name) continue;
      const id = String(b.id || b.name);
      if (seen.has(id)) continue;
      seen.add(id);
      boards.push({
        id,
        name: String(b.name).trim(),
        privacy: b.privacy || 'public',
      });
    }
    if (boards.length > 0) {
      await chrome.storage.local.set({ cachedWebBoards: boards, cachedWebBoardsAt: Date.now() });
    }
    return boards;
  } catch {
    return [];
  }
}

async function fetchExistingBoards(settingsOverride = null) {
  const boards = [];
  let bookmark = null;
  let safety = 0;

  while (safety < 10) {
    safety++;
    const query = bookmark
      ? `/boards?page_size=100&bookmark=${encodeURIComponent(bookmark)}`
      : '/boards?page_size=100';
    const data = await pinterestApiFetch(query, { method: 'GET' }, settingsOverride);
    const items = Array.isArray(data?.items) ? data.items : [];
    for (const b of items) {
      boards.push({
        id: b.id,
        name: b.name,
        privacy: b.privacy || 'PUBLIC',
        pinCount: b.pin_count ?? null,
      });
    }
    bookmark = data?.bookmark || null;
    if (!bookmark) break;
  }

  await chrome.storage.local.set({ cachedBoards: boards, cachedBoardsAt: Date.now() });
  return boards;
}

async function fetchBoardSections(boardId) {
  if (!boardId) return [];
  const data = await pinterestApiFetch(`/boards/${encodeURIComponent(boardId)}/sections?page_size=100`, {
    method: 'GET',
  });
  return (data?.items || []).map((s) => ({
    id: s.id,
    name: s.name,
  }));
}

async function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function downloadMediaBlob(url, expectedType = 'video/mp4') {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`下载素材失败 (HTTP ${res.status})`);
  }
  const blob = await res.blob();
  if (!blob || blob.size === 0) {
    throw new Error('下载到的素材为空');
  }
  return new Blob([blob], { type: blob.type || expectedType });
}

// ============================================================================
// Execution: API Mode (Native Video Pin or Explicit Cover-only Pin)
// ============================================================================

async function runApiUpload(task, payload) {
  const settings = await getSettings();
  if (!payload.boardId) {
    throw new Error('未选择现有 Pinterest 画板（禁止自动新建画板）');
  }

  const title = payload.title || normalizeTitle(payload.text, payload.authorHandle);
  const description = payload.description || buildDescription(payload);

  // Explicit cover-only fallback
  if (payload.saveKind === 'cover_only') {
    if (!payload.posterUrl) {
      throw new Error('缺少可用封面图 URL');
    }
    await upsertTask({ ...task, status: 'uploading', progressText: '正在保存封面链接 Pin…' });

    const body = {
      board_id: payload.boardId,
      title,
      description,
      link: payload.tweetUrl,
      media_source: {
        source_type: 'image_url',
        url: payload.posterUrl,
      },
    };
    if (payload.sectionId) body.board_section_id = payload.sectionId;

    const pin = await pinterestApiFetch(
      '/pins',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      settings
    );

    const pinUrl = `https://www.pinterest.com/pin/${pin.id}/`;
    await recordSavedHistory(payload.mediaKey, {
      pinId: pin.id,
      pinUrl,
      saveKind: 'cover_only',
      boardName: payload.boardName,
    });

    return upsertTask({
      ...task,
      status: 'saved_cover',
      pinId: pin.id,
      pinUrl,
      progressText: '已保存封面 + 原帖链接（非视频）',
      error: '',
    });
  }

  // Native Video Pin flow
  let videoBlob;
  if (payload.localFileBase64) {
    await upsertTask({ ...task, status: 'downloading', progressText: '正在读取本地视频文件…' });
    videoBlob = base64ToBlob(payload.localFileBase64, payload.localFileType || 'video/mp4');
  } else if (payload.mp4Url) {
    await upsertTask({ ...task, status: 'downloading', progressText: '正在获取原视频 MP4…' });
    videoBlob = await downloadMediaBlob(payload.mp4Url, 'video/mp4');
  } else {
    throw new Error('缺少可上传的视频文件');
  }

  const sizeMb = (videoBlob.size / (1024 * 1024)).toFixed(1);
  await upsertTask({
    ...task,
    status: 'uploading',
    progressText: `正在向 Pinterest 注册并上传视频 (${sizeMb} MB)…`,
  });

  // 1. Register video media upload
  const reg = await pinterestApiFetch(
    '/media',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ media_type: 'video' }),
    },
    settings
  );

  const mediaId = reg.media_id;
  const uploadUrl = reg.upload_url;
  const uploadParams = reg.upload_parameters || {};

  if (!mediaId || !uploadUrl) {
    throw new Error('Pinterest 未返回有效的视频上传地址');
  }

  // 2. Upload binary to Pinterest S3 presigned URL
  const formData = new FormData();
  for (const [k, v] of Object.entries(uploadParams)) {
    formData.append(k, String(v));
  }
  formData.append('file', videoBlob, `x_${payload.tweetId || Date.now()}.mp4`);

  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    body: formData,
  });
  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`视频文件上传失败 (HTTP ${uploadRes.status}) ${errText.slice(0, 120)}`);
  }

  // 3. Poll media processing status
  await upsertTask({
    ...task,
    mediaId,
    status: 'processing',
    progressText: '视频已上传，等待 Pinterest 转码处理…',
  });

  let mediaStatus = 'registered';
  for (let attempt = 1; attempt <= 60; attempt++) {
    await sleep(2500);
    const check = await pinterestApiFetch(`/media/${encodeURIComponent(mediaId)}`, { method: 'GET' }, settings);
    mediaStatus = check?.status || 'processing';
    if (mediaStatus === 'succeeded') break;
    if (mediaStatus === 'failed') {
      throw new Error('Pinterest 视频转码失败（请确认视频时长 ≥ 4 秒且为标准 MP4）');
    }
    await upsertTask({
      ...task,
      status: 'processing',
      progressText: `Pinterest 处理中 (${attempt * 2.5}s)…`,
    });
  }

  if (mediaStatus !== 'succeeded') {
    throw new Error('Pinterest 处理超时，请稍后重试');
  }

  // 4. Create the native Video Pin
  await upsertTask({
    ...task,
    status: 'uploading',
    progressText: '转码完成，正在写入目标画板…',
  });

  const mediaSource = {
    source_type: 'video_id',
    media_id: mediaId,
  };
  if (payload.posterUrl) {
    mediaSource.cover_image_url = payload.posterUrl;
  } else {
    mediaSource.cover_image_key_frame_time = 1;
  }

  const pinBody = {
    board_id: payload.boardId,
    title,
    description,
    link: payload.tweetUrl,
    media_source: mediaSource,
  };
  if (payload.sectionId) pinBody.board_section_id = payload.sectionId;

  const pin = await pinterestApiFetch(
    '/pins',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pinBody),
    },
    settings
  );

  const pinUrl = `https://www.pinterest.com/pin/${pin.id}/`;
  await recordSavedHistory(payload.mediaKey, {
    pinId: pin.id,
    pinUrl,
    saveKind: 'video',
    boardName: payload.boardName,
  });

  return upsertTask({
    ...task,
    status: 'saved_video',
    pinId: pin.id,
    pinUrl,
    progressText: '已保存原生视频 Pin',
    error: '',
  });
}

// ============================================================================
// Execution: Web Pin Creation Tool Bridge (Zero-config)
// ============================================================================

async function runWebBridgeUpload(task, payload) {
  const isCoverOnly = payload.saveKind === 'cover_only';
  let fileBase64 = '';
  let fileName = '';
  let fileMime = '';

  if (isCoverOnly) {
    if (!payload.posterUrl) throw new Error('缺少可用封面图 URL');
    await upsertTask({ ...task, status: 'downloading', progressText: '正在获取封面图…' });
    const imgBlob = await downloadMediaBlob(payload.posterUrl, 'image/jpeg');
    fileBase64 = await arrayBufferToBase64(await imgBlob.arrayBuffer());
    fileMime = imgBlob.type || 'image/jpeg';
    fileName = `x_${payload.tweetId || Date.now()}_cover.jpg`;
  } else if (payload.localFileBase64) {
    fileBase64 = payload.localFileBase64;
    fileMime = payload.localFileType || 'video/mp4';
    fileName = payload.localFileName || `x_${payload.tweetId || Date.now()}.mp4`;
  } else if (payload.mp4Url) {
    await upsertTask({ ...task, status: 'downloading', progressText: '正在获取原视频 MP4…' });
    const videoBlob = await downloadMediaBlob(payload.mp4Url, 'video/mp4');
    fileBase64 = await arrayBufferToBase64(await videoBlob.arrayBuffer());
    fileMime = 'video/mp4';
    fileName = `x_${payload.tweetId || Date.now()}.mp4`;
  } else {
    throw new Error('缺少可上传的视频文件');
  }

  const jobId = `job_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  pendingWebJobs.set(jobId, {
    jobId,
    taskId: task.id,
    mediaKey: payload.mediaKey,
    saveKind: payload.saveKind || 'video',
    fileBase64,
    fileMime,
    fileName,
    title: payload.title || normalizeTitle(payload.text, payload.authorHandle),
    description: payload.description || buildDescription(payload),
    link: payload.tweetUrl || '',
    boardName: payload.boardName || 'UI/UX',
    createdAt: Date.now(),
  });

  await upsertTask({
    ...task,
    jobId,
    status: 'uploading',
    progressText: '正在打开 Pinterest 创建页并填入视频…',
  });

  const targetUrl = `https://www.pinterest.com/pin-creation-tool/?tp_job=${encodeURIComponent(jobId)}`;
  await chrome.tabs.create({ url: targetUrl, active: true });

  return upsertTask({
    ...task,
    status: 'awaiting_publish',
    progressText: '已打开 Pinterest 编辑器，等待填入与你点击发布',
  });
}

// ============================================================================
// Message Router
// ============================================================================

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return;

  (async () => {
    try {
      switch (msg.type) {
        case 'GET_STATE': {
          const [settings, tasks, history, cached] = await Promise.all([
            getSettings(),
            getTasks(),
            getSavedHistory(),
            chrome.storage.local.get(['cachedBoards', 'cachedBoardsAt', 'cachedWebBoards']),
          ]);
          sendResponse({
            ok: true,
            settings,
            tasks,
            savedHistory: history,
            boards: cached.cachedBoards || [],
            webBoards: cached.cachedWebBoards || [],
            boardsUpdatedAt: cached.cachedBoardsAt || null,
          });
          return;
        }

        case 'SAVE_SETTINGS': {
          const next = await saveSettings(msg.settings || {});
          sendResponse({ ok: true, settings: next });
          return;
        }

        case 'FETCH_WEB_BOARDS': {
          const boards = await fetchWebBoards();
          sendResponse({ ok: true, boards });
          return;
        }

        case 'FETCH_BOARDS': {
          const override = msg.settingsOverride || null;
          const boards = await fetchExistingBoards(override);
          sendResponse({ ok: true, boards });
          return;
        }

        case 'FETCH_SECTIONS': {
          const sections = await fetchBoardSections(msg.boardId);
          sendResponse({ ok: true, sections });
          return;
        }

        case 'START_SAVE': {
          const payload = msg.payload || {};
          const settings = await getSettings();
          const mode = payload.mode || settings.mode || 'web';

          const task = await upsertTask({
            id: payload.taskId || `task_${Date.now()}`,
            mediaKey: payload.mediaKey || `${payload.tweetId || 'local'}:${payload.mediaIndex || 0}`,
            tweetId: payload.tweetId || '',
            tweetUrl: payload.tweetUrl || '',
            authorHandle: payload.authorHandle || '',
            posterUrl: payload.posterUrl || '',
            title: payload.title || normalizeTitle(payload.text, payload.authorHandle),
            boardName: payload.boardName || settings.webBoardName || 'UI/UX',
            saveKind: payload.saveKind || 'video',
            mode,
            status: 'downloading',
            progressText: '准备开始…',
            error: '',
            pinUrl: '',
            // Preserve retry payload (without huge base64 in storage)
            retryMeta: {
              mediaKey: payload.mediaKey,
              tweetId: payload.tweetId,
              mediaIndex: payload.mediaIndex,
              tweetUrl: payload.tweetUrl,
              authorHandle: payload.authorHandle,
              credits: payload.credits,
              text: payload.text,
              posterUrl: payload.posterUrl,
              mp4Url: payload.mp4Url,
              boardId: payload.boardId,
              sectionId: payload.sectionId,
              boardName: payload.boardName,
              saveKind: payload.saveKind || 'video',
              mode,
            },
          });

          // Acknowledge immediately so UI stays responsive; run upload in background
          sendResponse({ ok: true, task });

          try {
            if (mode === 'api') {
              await runApiUpload(task, payload);
            } else {
              await runWebBridgeUpload(task, payload);
            }
          } catch (err) {
            await upsertTask({
              ...task,
              status: 'failed',
              progressText: '保存失败',
              error: err?.message || String(err),
            });
          }
          return;
        }

        case 'GET_WEB_JOB': {
          const job = pendingWebJobs.get(msg.jobId);
          if (!job) {
            sendResponse({ ok: false, error: '未找到待填充的任务（可能已消费或过期）' });
            return;
          }
          // Keep job briefly in case Pinterest reloads the editor once, clean up after 5 min
          setTimeout(() => pendingWebJobs.delete(msg.jobId), 5 * 60 * 1000);
          sendResponse({ ok: true, job });
          return;
        }

        case 'WEB_JOB_STATUS': {
          const tasks = await getTasks();
          const target = tasks.find((t) => t.id === msg.taskId || t.jobId === msg.jobId);
          if (target) {
            const nextStatus = msg.status || target.status;
            await upsertTask({
              ...target,
              status: nextStatus,
              progressText: msg.progressText || target.progressText,
              pinUrl: msg.pinUrl || target.pinUrl || '',
              error: msg.error || '',
            });
            if (nextStatus === 'saved_video' || nextStatus === 'saved_cover') {
              await recordSavedHistory(target.mediaKey, {
                pinUrl: msg.pinUrl || '',
                saveKind: target.saveKind,
                boardName: target.boardName,
              });
            }
          }
          sendResponse({ ok: true });
          return;
        }

        case 'CLEAR_FINISHED_TASKS': {
          const tasks = await getTasks();
          const kept = tasks.filter(
            (t) => t.status === 'downloading' || t.status === 'uploading' || t.status === 'processing'
          );
          await saveTasks(kept);
          sendResponse({ ok: true, tasks: kept });
          return;
        }

        case 'SCAN_ACTIVE_TAB': {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab || !tab.id) {
            sendResponse({ ok: false, error: '未找到当前活动标签页' });
            return;
          }
          const url = tab.url || '';
          const isX = /^https:\/\/(x|twitter)\.com\//.test(url);
          if (!isX) {
            sendResponse({ ok: true, notX: true, tabUrl: url, tabId: tab.id });
            return;
          }

          const statusMatch = url.match(/^https:\/\/(?:x|twitter)\.com\/([^/]+)\/status\/(\d+)/);
          const focalTweetId = statusMatch ? statusMatch[2] : null;

          let scan = null;
          try {
            const res = await chrome.tabs.sendMessage(tab.id, { type: 'SCAN_PAGE' });
            scan = res?.data || null;
          } catch {
            scan = null;
          }

          // Fallback / enrich via official X Syndication CDN so videos work immediately even without reloading the tab
          if (focalTweetId) {
            const hasValidMp4 = scan?.candidates?.some((c) => c.hasMp4);
            if (!hasValidMp4) {
              const synItems = await fetchTweetFromSyndication(focalTweetId);
              if (synItems.length > 0) {
                scan = {
                  pageType: 'status',
                  pageUrl: url,
                  focalTweetId,
                  candidates: synItems,
                  needsReloadHint: false,
                };
              }
            }
          } else if (scan?.candidates?.length) {
            // Enrich up to 5 timeline candidates missing MP4
            const missing = scan.candidates.filter((c) => !c.hasMp4 && c.tweetId).slice(0, 5);
            if (missing.length > 0) {
              const enriched = await Promise.all(
                missing.map((c) => fetchTweetFromSyndication(c.tweetId))
              );
              const byKey = new Map();
              for (const list of enriched) {
                for (const item of list) byKey.set(item.key, item);
              }
              scan.candidates = scan.candidates.map((c) => byKey.get(c.key) || c);
              scan.needsReloadHint = scan.candidates.some((c) => !c.hasMp4);
            }
          }

          if (!scan) {
            sendResponse({
              ok: true,
              notX: false,
              tabId: tab.id,
              tabUrl: url,
              needsReload: true,
              scan: null,
            });
            return;
          }

          sendResponse({ ok: true, notX: false, tabId: tab.id, tabUrl: url, scan });
          return;
        }

        case 'RELOAD_ACTIVE_TAB': {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab?.id) {
            await chrome.tabs.reload(tab.id);
          }
          sendResponse({ ok: true });
          return;
        }

        default:
          sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();

  return true;
});
