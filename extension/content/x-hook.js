/**
 * x-hook.js (MAIN world, document_start)
 * Passively reads JSON responses already fetched by the X web app
 * to index video MP4 variants, posters, and tweet attribution metadata.
 * Does not issue extra network requests, read cookies, or modify responses.
 */
(() => {
  if (window.__TO_PINTEREST_HOOK_INSTALLED__) return;
  window.__TO_PINTEREST_HOOK_INSTALLED__ = true;

  const MSG_SOURCE = 'to-pinterest-x-hook';
  const cache = new Map();
  window.__TO_PINTEREST_CACHE__ = cache;

  function isTargetApiUrl(url) {
    if (typeof url !== 'string') return false;
    return (
      url.includes('/i/api/graphql/') ||
      url.includes('/i/api/1.1/') ||
      url.includes('/i/api/2/')
    );
  }

  function extractCredits(text, authorHandle) {
    if (!text) return [];
    const credits = [];
    const seen = new Set();
    const authorLower = (authorHandle || '').toLowerCase();

    // Explicit credit patterns: "by @foo", "via @foo", "credit @foo", "from @foo", "作者 @foo", "设计 @foo"
    const explicitRe = /(?:by|via|credit|credits|from|made by|designed by|作者|来源|设计|原作者)[:：\s]*@([A-Za-z0-9_]{1,15})/gi;
    let m;
    while ((m = explicitRe.exec(text)) !== null) {
      const handle = m[1];
      const lower = handle.toLowerCase();
      if (lower !== authorLower && !seen.has(lower)) {
        seen.add(lower);
        credits.push(handle);
      }
    }
    return credits;
  }

  function cleanTweetText(text) {
    if (!text) return '';
    return text.replace(/https:\/\/t\.co\/\w+/g, '').replace(/\s+/g, ' ').trim();
  }

  function unwrapTweetResult(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.__typename === 'TweetWithVisibilityResults' && node.tweet) {
      return node.tweet;
    }
    if (node.result) return unwrapTweetResult(node.result);
    if (node.legacy && (node.rest_id || node.legacy.id_str)) {
      return node;
    }
    return null;
  }

  function extractUserInfo(tweetObj) {
    const userRes =
      tweetObj?.core?.user_results?.result ||
      tweetObj?.author?.result ||
      null;
    const legacy = userRes?.legacy || {};
    const core = userRes?.core || {};
    const handle = core.screen_name || legacy.screen_name || '';
    const name = core.name || legacy.name || handle;
    const avatarUrl = userRes?.avatar?.image_url || legacy.profile_image_url_https || '';
    return { handle, name, avatarUrl };
  }

  function extractMediaFromTweet(tweetObj, tweetId) {
    const legacy = tweetObj.legacy || {};
    const mediaList =
      legacy.extended_entities?.media ||
      legacy.entities?.media ||
      [];

    if (!Array.isArray(mediaList) || mediaList.length === 0) return [];

    const results = [];
    mediaList.forEach((m, index) => {
      if (!m || (m.type !== 'video' && m.type !== 'animated_gif')) return;
      const variants = (m.video_info?.variants || [])
        .filter((v) => v && v.content_type === 'video/mp4' && v.url)
        .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));

      const bestVariant = variants[0] || null;
      const aspectRatio = Array.isArray(m.video_info?.aspect_ratio)
        ? m.video_info.aspect_ratio
        : null;

      results.push({
        mediaKey: m.media_key || `${tweetId}:${index}`,
        mediaIndex: index,
        type: m.type,
        posterUrl: m.media_url_https || '',
        durationMs: m.video_info?.duration_millis || null,
        aspectRatio,
        mp4Url: bestVariant ? bestVariant.url : '',
        bitrate: bestVariant?.bitrate || null,
        variants: variants.map((v) => ({
          url: v.url,
          bitrate: v.bitrate || 0,
        })),
      });
    });

    return results;
  }

  function parseTweetNode(rawNode, collected) {
    const tweetObj = unwrapTweetResult(rawNode);
    if (!tweetObj) return null;

    const legacy = tweetObj.legacy || {};
    const tweetId = String(tweetObj.rest_id || legacy.id_str || '');
    if (!tweetId) return null;

    const user = extractUserInfo(tweetObj);
    const fullText =
      tweetObj.note_tweet?.note_tweet_results?.result?.text ||
      legacy.full_text ||
      '';
    const media = extractMediaFromTweet(tweetObj, tweetId);

    let quotedTweetId = null;
    const quotedNode = tweetObj.quoted_status_result || legacy.quoted_status_result;
    if (quotedNode) {
      const quotedRecord = parseTweetNode(quotedNode, collected);
      if (quotedRecord) {
        quotedTweetId = quotedRecord.tweetId;
      }
    }

    // Handle retweet wrapper
    let retweetedTweetId = null;
    if (legacy.retweeted_status_result) {
      const rtRecord = parseTweetNode(legacy.retweeted_status_result, collected);
      if (rtRecord) {
        retweetedTweetId = rtRecord.tweetId;
      }
    }

    const cleanUrl = user.handle
      ? `https://x.com/${user.handle}/status/${tweetId}`
      : `https://x.com/i/status/${tweetId}`;

    const record = {
      tweetId,
      authorHandle: user.handle,
      authorName: user.name,
      authorAvatar: user.avatarUrl,
      text: cleanTweetText(fullText),
      rawText: fullText,
      credits: extractCredits(fullText, user.handle),
      tweetUrl: cleanUrl,
      quotedTweetId,
      retweetedTweetId,
      media,
      updatedAt: Date.now(),
    };

    const prev = cache.get(tweetId);
    // Merge: keep richer media/handle info if already present
    const merged = prev
      ? {
          ...prev,
          ...record,
          authorHandle: record.authorHandle || prev.authorHandle,
          authorName: record.authorName || prev.authorName,
          media: record.media.length > 0 ? record.media : prev.media,
          quotedTweetId: record.quotedTweetId || prev.quotedTweetId,
        }
      : record;

    cache.set(tweetId, merged);
    collected.push(merged);
    return merged;
  }

  function walkJson(obj, collected, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 28) return;

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        walkJson(obj[i], collected, depth + 1);
      }
      return;
    }

    // Detect Tweet object shape
    if (
      (obj.__typename === 'Tweet' || obj.__typename === 'TweetWithVisibilityResults') ||
      (obj.legacy && (obj.rest_id || obj.legacy.id_str) && (obj.legacy.full_text !== undefined || obj.legacy.extended_entities))
    ) {
      parseTweetNode(obj, collected);
    }

    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const val = obj[keys[i]];
      if (val && typeof val === 'object') {
        walkJson(val, collected, depth + 1);
      }
    }
  }

  function processPayload(data) {
    try {
      const collected = [];
      walkJson(data, collected);
      if (collected.length === 0) return;

      // Deduplicate by tweetId before posting to bridge
      const uniqueMap = new Map();
      for (const item of collected) {
        uniqueMap.set(item.tweetId, item);
      }
      window.postMessage(
        {
          source: MSG_SOURCE,
          type: 'TWEETS_INDEXED',
          tweets: Array.from(uniqueMap.values()),
        },
        '*'
      );
    } catch {
      // Never interfere with X's own runtime
    }
  }

  // Respond to explicit cache sync requests from x-bridge.js (eliminates document_start race)
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.data?.source === 'to-pinterest-x-bridge' && event.data?.type === 'REQUEST_CACHE') {
      if (cache.size > 0) {
        window.postMessage(
          {
            source: MSG_SOURCE,
            type: 'TWEETS_INDEXED',
            tweets: Array.from(cache.values()),
          },
          '*'
        );
      }
    }
  });

  // Hook window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const req = args[0];
      const url =
        typeof req === 'string'
          ? req
          : req instanceof URL
            ? req.href
            : req?.url || '';
      const promise = origFetch.apply(this, args);

      if (isTargetApiUrl(url)) {
        promise
          .then((res) => {
            if (!res || !res.ok) return;
            const ct = res.headers?.get('content-type') || '';
            if (!ct.includes('json')) return;
            res
              .clone()
              .json()
              .then(processPayload)
              .catch(() => {});
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__tpUrl = typeof url === 'string' ? url : String(url || '');
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (isTargetApiUrl(this.__tpUrl)) {
      this.addEventListener('load', function () {
        try {
          if (this.status >= 200 && this.status < 300) {
            if (this.responseType === '' || this.responseType === 'text') {
              const parsed = JSON.parse(this.responseText);
              processPayload(parsed);
            } else if (this.responseType === 'json' && this.response) {
              processPayload(this.response);
            }
          }
        } catch {
          // Ignore non-JSON payloads
        }
      });
    }
    return origSend.apply(this, args);
  };
})();
