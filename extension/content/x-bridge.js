/**
 * x-bridge.js (ISOLATED world, document_start)
 * Bridges passive tweet cache from x-hook.js with DOM context on X pages.
 * Strictly separates focal tweet vs replies/recommendations on status pages,
 * and limits timeline scanning to currently loaded/visible tweets.
 */
(() => {
  if (window.__TO_PINTEREST_BRIDGE_INSTALLED__) return;
  window.__TO_PINTEREST_BRIDGE_INSTALLED__ = true;

  const HOOK_SOURCE = 'to-pinterest-x-hook';
  const tweetCache = new Map();

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== HOOK_SOURCE || data.type !== 'TWEETS_INDEXED') return;
    if (!Array.isArray(data.tweets)) return;

    for (const t of data.tweets) {
      if (!t || !t.tweetId) continue;
      const prev = tweetCache.get(t.tweetId);
      tweetCache.set(t.tweetId, prev ? { ...prev, ...t, media: t.media?.length ? t.media : prev.media } : t);
    }
  });

  function parseStatusUrl(href) {
    try {
      const u = new URL(href);
      const m = u.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
      if (m) {
        return { handle: m[1], tweetId: m[2] };
      }
    } catch {
      // ignore
    }
    return null;
  }

  function buildCandidateItem(tweet, media, extra = {}) {
    return {
      key: `${tweet.tweetId}:${media.mediaIndex}`,
      tweetId: tweet.tweetId,
      mediaIndex: media.mediaIndex,
      mediaKey: media.mediaKey || `${tweet.tweetId}:${media.mediaIndex}`,
      mediaType: media.type || 'video',
      posterUrl: media.posterUrl || '',
      mp4Url: media.mp4Url || '',
      hasMp4: Boolean(media.mp4Url),
      durationMs: media.durationMs || null,
      aspectRatio: media.aspectRatio || null,
      authorHandle: tweet.authorHandle || '',
      authorName: tweet.authorName || tweet.authorHandle || '',
      credits: tweet.credits || [],
      text: tweet.text || '',
      tweetUrl: tweet.tweetUrl || `https://x.com/i/status/${tweet.tweetId}`,
      sourceKind: extra.sourceKind || 'focal', // 'focal' | 'quoted' | 'timeline'
      sourceLabel: extra.sourceLabel || '',
      fromDomFallback: Boolean(extra.fromDomFallback),
    };
  }

  function extractDomFallbackForArticle(article, forcedTweetId = null, forcedHandle = '') {
    if (!article) return null;

    // Locate status link belonging to this article
    let tweetId = forcedTweetId;
    let handle = forcedHandle;
    if (!tweetId) {
      const timeLink = article.querySelector('a time')?.closest('a');
      const parsed = timeLink ? parseStatusUrl(timeLink.href) : null;
      if (parsed) {
        tweetId = parsed.tweetId;
        handle = parsed.handle;
      }
    }
    if (!tweetId) return null;

    // Check if there is a video element or videoPlayer container
    const videoEl = article.querySelector('video');
    const playerEl = article.querySelector('[data-testid="videoPlayer"], [data-testid="videoComponent"]');
    if (!videoEl && !playerEl) return null;

    const posterUrl =
      videoEl?.getAttribute('poster') ||
      playerEl?.querySelector('img')?.src ||
      '';

    const textEl = article.querySelector('[data-testid="tweetText"]');
    const text = textEl ? textEl.innerText.replace(/\s+/g, ' ').trim() : '';

    const userNameEl = article.querySelector('[data-testid="User-Name"]');
    let authorName = handle;
    if (userNameEl) {
      const firstSpan = userNameEl.querySelector('span');
      if (firstSpan?.textContent) authorName = firstSpan.textContent.trim();
      if (!handle) {
        const handleMatch = userNameEl.innerText.match(/@([A-Za-z0-9_]{1,15})/);
        if (handleMatch) handle = handleMatch[1];
      }
    }

    const tweetUrl = handle
      ? `https://x.com/${handle}/status/${tweetId}`
      : `https://x.com/i/status/${tweetId}`;

    return {
      key: `${tweetId}:0`,
      tweetId,
      mediaIndex: 0,
      mediaKey: `${tweetId}:0`,
      mediaType: 'video',
      posterUrl,
      mp4Url: '',
      hasMp4: false,
      durationMs: null,
      aspectRatio: null,
      authorHandle: handle,
      authorName,
      credits: [],
      text,
      tweetUrl,
      sourceKind: forcedTweetId ? 'focal' : 'timeline',
      sourceLabel: forcedTweetId ? '当前原帖' : '',
      fromDomFallback: true,
    };
  }

  function findFocalArticleInDom(focalTweetId) {
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    for (const art of articles) {
      // On X detail pages, the focal tweet has a link to /status/<id>/analytics or time link or is the main tweet
      const links = Array.from(art.querySelectorAll(`a[href*="/status/${focalTweetId}"]`));
      if (links.length > 0) {
        // Make sure it's not a quoted card inside a reply
        const isDirectLink = links.some((a) => !a.closest('[role="link"][tabindex="0"]'));
        if (isDirectLink) return art;
      }
    }
    return articles[0] || null;
  }

  function scanDetailPage(statusInfo) {
    const { tweetId: focalTweetId, handle: urlHandle } = statusInfo;
    const candidates = [];
    const focalTweet = tweetCache.get(focalTweetId);

    if (focalTweet) {
      // If focal tweet is a retweet, unwrap for media display while keeping attribution accurate
      const primary = focalTweet.retweetedTweetId
        ? tweetCache.get(focalTweet.retweetedTweetId) || focalTweet
        : focalTweet;

      if (primary.media && primary.media.length > 0) {
        primary.media.forEach((m, idx) => {
          const multi = primary.media.length > 1;
          candidates.push(
            buildCandidateItem(primary, m, {
              sourceKind: 'focal',
              sourceLabel: multi ? `原帖视频 ${idx + 1}/${primary.media.length}` : '当前原帖',
            })
          );
        });
      }

      // Check quoted tweet attached to the focal tweet (do NOT misattribute to focal author)
      if (primary.quotedTweetId) {
        const quoted = tweetCache.get(primary.quotedTweetId);
        if (quoted && quoted.media && quoted.media.length > 0) {
          quoted.media.forEach((m, idx) => {
            const multi = quoted.media.length > 1;
            candidates.push(
              buildCandidateItem(quoted, m, {
                sourceKind: 'quoted',
                sourceLabel: multi
                  ? `引用原帖 @${quoted.authorHandle} (${idx + 1}/${quoted.media.length})`
                  : `引用原帖 @${quoted.authorHandle}`,
              })
            );
          });
        }
      }
    }

    // Fallback: if cache hasn't captured this tweet yet (e.g., page was opened before extension loaded)
    let needsReloadHint = false;
    if (candidates.length === 0) {
      const focalArticle = findFocalArticleInDom(focalTweetId);
      const domFallback = extractDomFallbackForArticle(focalArticle, focalTweetId, urlHandle);
      if (domFallback) {
        candidates.push(domFallback);
        needsReloadHint = true;
      }
    }

    return {
      pageType: 'status',
      pageUrl: window.location.href,
      focalTweetId,
      candidates,
      needsReloadHint,
      cacheSize: tweetCache.size,
    };
  }

  function scanTimelinePage() {
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    const vh = window.innerHeight || 900;
    const viewportCenter = vh / 2;

    const scoredArticles = [];
    for (const art of articles) {
      const rect = art.getBoundingClientRect();
      // Keep tweets within 1.5x viewport above/below
      if (rect.bottom < -vh * 0.5 || rect.top > vh * 2.0) continue;
      const center = (rect.top + rect.bottom) / 2;
      const dist = Math.abs(center - viewportCenter);
      const isVisible = rect.bottom > 0 && rect.top < vh;
      scoredArticles.push({ art, dist, isVisible });
    }

    scoredArticles.sort((a, b) => {
      if (a.isVisible !== b.isVisible) return a.isVisible ? -1 : 1;
      return a.dist - b.dist;
    });

    const candidates = [];
    const seenKeys = new Set();
    let needsReloadHint = false;

    for (const { art } of scoredArticles) {
      const timeLink = art.querySelector('a time')?.closest('a');
      const parsed = timeLink ? parseStatusUrl(timeLink.href) : null;
      if (!parsed) continue;

      const cached = tweetCache.get(parsed.tweetId);
      if (cached) {
        const primary = cached.retweetedTweetId
          ? tweetCache.get(cached.retweetedTweetId) || cached
          : cached;

        if (primary.media?.length) {
          primary.media.forEach((m) => {
            const item = buildCandidateItem(primary, m, {
              sourceKind: 'timeline',
              sourceLabel: `@${primary.authorHandle}`,
            });
            if (!seenKeys.has(item.key)) {
              seenKeys.add(item.key);
              candidates.push(item);
            }
          });
        }

        if (primary.quotedTweetId) {
          const quoted = tweetCache.get(primary.quotedTweetId);
          if (quoted?.media?.length) {
            quoted.media.forEach((m) => {
              const item = buildCandidateItem(quoted, m, {
                sourceKind: 'quoted',
                sourceLabel: `引用 @${quoted.authorHandle}`,
              });
              if (!seenKeys.has(item.key)) {
                seenKeys.add(item.key);
                candidates.push(item);
              }
            });
          }
        }
      } else {
        const fallback = extractDomFallbackForArticle(art);
        if (fallback && !seenKeys.has(fallback.key)) {
          seenKeys.add(fallback.key);
          candidates.push(fallback);
          needsReloadHint = true;
        }
      }
    }

    return {
      pageType: 'timeline',
      pageUrl: window.location.href,
      focalTweetId: null,
      candidates,
      needsReloadHint,
      cacheSize: tweetCache.size,
    };
  }

  // Ask x-hook.js for any tweets indexed before x-bridge.js registered its listener
  window.postMessage({ source: 'to-pinterest-x-bridge', type: 'REQUEST_CACHE' }, '*');

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'SCAN_PAGE') {
      window.postMessage({ source: 'to-pinterest-x-bridge', type: 'REQUEST_CACHE' }, '*');
      setTimeout(() => {
        const statusInfo = parseStatusUrl(window.location.href);
        const result = statusInfo ? scanDetailPage(statusInfo) : scanTimelinePage();
        sendResponse({ ok: true, data: result });
      }, 30);
      return true;
    }

    if (msg.type === 'PING_BRIDGE') {
      sendResponse({ ok: true, cacheSize: tweetCache.size });
      return true;
    }
  });
})();
