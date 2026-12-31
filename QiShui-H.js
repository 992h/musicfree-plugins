/**
 * @name Qi Shui-H
 * @description 对接汽水音乐（qishui.com）的 MusicFree 音源插件
 * @version 1.0.0
 * @author MusicFree 插件
 * @supportedSearchType music,artist
 *
 * 说明：
 *  - 搜索 / 歌曲信息 / 歌词 / 评论 / 导入：走汽水音乐官方车机搜索接口 + 网页版曲目详情接口；
 *  - 播放：汽水音乐的正片音频需要登录（且会员曲目仅会员可听），匿名只能拿到 30 秒试听，
 *    因此取流默认走「同名歌曲多源兜底」（酷我），兜底失败时回退汽水官方 30 秒试听片段。
 */

"use strict";

const axios = require("axios");

const HEADERS_MOBILE = {
  "User-Agent":
    "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
  Accept: "application/json",
};
const HEADERS_PC = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  Referer: "https://www.qishui.com/",
};
const HEADERS_KUWO = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/106.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  Referer: "https://www.kuwo.cn/",
};

const PAGE_SIZE = 30;
const SEARCH_API = "https://api-vehicle.volcengine.com/v2/search/type";
const DETAIL_API = "https://beta-luna.douyin.com/luna/h5/seo_track";

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

const detailCache = new Map(); // trackId -> { ts, data }
const DETAIL_TTL = 10 * 60 * 1000;

function pickCover(urls) {
  if (!Array.isArray(urls) || !urls.length) return undefined;
  return urls[0];
}

function norm(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/[\s\-—_/、,，.。!！?？'"“”‘’()（）\[\]【】&+·]/g, "");
}

/* ------------------------------------------------------------------ */
/* 汽水音乐接口                                                         */
/* ------------------------------------------------------------------ */

// 车机搜索接口：匿名可用，返回 item_id / 标题 / 艺人 / 时长 / 封面
async function searchMusic(keyword, page) {
  const offset = (Math.max(1, page) - 1) * PAGE_SIZE;
  const res = await axios.get(SEARCH_API, {
    params: {
      keyword,
      search_type: "music",
      limit: PAGE_SIZE,
      real_offset: offset,
      search_source: "qishui",
    },
    headers: HEADERS_MOBILE,
    timeout: 20000,
    validateStatus: () => true,
  });
  const body = res.data || {};
  const data = body.data || {};
  const list = Array.isArray(data.list) ? data.list : [];
  return {
    // 该接口的 offset 参数不生效（翻页返回的仍是首页数据），因此只提供一页
    isEnd: true,
    data: list.map(formatTrack),
  };
}

function formatTrack(item) {
  const author = (item.author_info && item.author_info.name) || "";
  const vip = !!(item.qishui_label_info && item.qishui_label_info.only_vip_playable);
  return {
    id: String(item.item_id),
    title: item.title || "",
    artist: author,
    album: item.collection_name || "",
    artwork: item.cover_url || undefined,
    duration: Number(item.duration) || 0,
    platform: "Qi Shui-H",
    _vip: vip,
  };
}

// 网页版曲目详情：歌词、评论、专辑曲目、试听流
async function getTrackDetail(trackId) {
  const key = String(trackId);
  const hit = detailCache.get(key);
  if (hit && Date.now() - hit.ts < DETAIL_TTL) return hit.data;

  const res = await axios.get(DETAIL_API, {
    params: { track_id: key, device_platform: "web" },
    headers: HEADERS_MOBILE,
    timeout: 20000,
    validateStatus: () => true,
  });
  const body = res.data || {};
  const status = body.status_info || {};
  if (typeof body.status_code === "number" && body.status_code !== 0) {
    throw new Error("汽水音乐接口返回错误：" + (status.status_msg || body.status_code));
  }
  if (!body.seo_track) throw new Error("汽水音乐接口未返回曲目信息");

  detailCache.set(key, { ts: Date.now(), data: body });
  return body;
}

// 汽水官方 30 秒试听流（匿名唯一能拿到的汽水音频）
function pickPreviewUrl(detail) {
  const tp = detail && detail.track_player;
  if (!tp || !tp.video_model) return null;
  let model;
  try {
    model = typeof tp.video_model === "string" ? JSON.parse(tp.video_model) : tp.video_model;
  } catch (e) {
    return null;
  }
  const list = (model && model.video_list) || [];
  const first = list.find((v) => v && (v.main_url || v.backup_url)) || null;
  if (!first) return null;
  return first.main_url || first.backup_url;
}

/* ------------------------------------------------------------------ */
/* 歌词：汽水 krc -> LRC                                                */
/* ------------------------------------------------------------------ */

function krcToLrc(krc) {
  const src = String(krc || "");
  if (!src.trim()) return "";
  const out = [];
  const lines = src.split(/\r?\n/);
  for (const line of lines) {
    const m = /^\[(\d+),\d+\](.*)$/.exec(line.trim());
    if (!m) continue;
    const startMs = Number(m[1]);
    const text = m[2]
      .replace(/<\d+,\d+,\d+>/g, "") // 逐字时间轴
      .replace(/<[^>]*>/g, "")
      .trim();
    if (!text) continue;
    const mm = String(Math.floor(startMs / 60000)).padStart(2, "0");
    const ss = String(Math.floor((startMs % 60000) / 1000)).padStart(2, "0");
    const cs = String(Math.floor((startMs % 1000) / 10)).padStart(2, "0");
    out.push("[" + mm + ":" + ss + "." + cs + "]" + text);
  }
  return out.join("\n");
}

/* ------------------------------------------------------------------ */
/* 多源兜底：酷我（同名歌曲整曲取流）                                     */
/* ------------------------------------------------------------------ */

const BR_MAP = {
  low: ["128kmp3"],
  standard: ["320kmp3", "128kmp3"],
  high: ["320kmp3"],
  super: ["2000kflac", "320kmp3"],
};

async function kuwoSearch(keyword) {
  const params =
    "client=kt&pn=0&rn=10&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1" +
    "&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json" +
    "&vermerge=1&mobi=1&issubtitle=1&itemset=web_2013&pcjson=1";
  const url = "https://search.kuwo.cn/r.s?" + params + "&all=" + encodeURIComponent(keyword).replace(/%20/g, "+");
  const res = await axios.get(url, { headers: HEADERS_KUWO, timeout: 20000, validateStatus: () => true });
  let body = res.data;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body.replace(/(\w+):/g, '"$1":').replace(/'/g, '"'));
    } catch (e) {
      return [];
    }
  }
  return Array.isArray(body && body.abslist) ? body.abslist : [];
}

function scoreKuwo(cand, title, artist, duration) {
  const nt = norm(title);
  const nn = norm(cand.SONGNAME);
  if (!nt || !nn) return -1;
  let score = 0;
  if (nt === nn) {
    score += 100;
  } else {
    // 包含关系也认，但防止「zzz」这类短词误配长标题
    const shorter = Math.min(nt.length, nn.length);
    const longer = Math.max(nt.length, nn.length);
    if (longer > 0 && shorter / longer >= 0.6 && (nn.includes(nt) || nt.includes(nn))) score += 50;
    else return -1;
  }

  const na = norm(cand.ARTIST);
  const artists = String(artist || "")
    .split(/[/&、,，]/)
    .map(norm)
    .filter(Boolean);
  if (artists.some((a) => na.includes(a))) score += 25;

  const d1 = Number(duration) || 0;
  const d2 = Number(cand.DURATION) || 0;
  if (d1 && d2) {
    const diff = Math.abs(d1 - d2);
    if (diff <= 3) score += 30;
    else if (diff <= 8) score += 15;
    else if (diff > 30) score -= 20;
  }
  return score;
}

function kuwoRid(cand) {
  const raw = String(cand.MUSICRID || cand.DC_TARGETID || "");
  return raw.replace(/^MUSIC_?/i, "");
}

async function kuwoPlayUrl(rid, br) {
  const url =
    "https://nmobi.kuwo.cn/mobi.s?f=web&user=0" +
    "&source=kwplayerhd_ar_4.3.0.8_tianbao_T1A_qirui.apk" +
    "&type=convert_url_with_sign&rid=" + rid + "&br=" + br;
  const res = await axios.get(url, { headers: HEADERS_KUWO, timeout: 20000, validateStatus: () => true });
  const body = res.data || {};
  const data = body.data || {};
  if (!data.url) return null;
  return {
    // 酷我 CDN 走明文 HTTP 会被中断，统一改成 HTTPS
    url: String(data.url).replace(/^http:/, "https:"),
    bitrate: Number(data.bitrate) || 0,
    format: data.format || "",
  };
}

// 主流程：先找同名歌曲，再按音质取流
async function resolveFromKuwo(mediaItem, quality) {
  const cands = await kuwoSearch([mediaItem.title, mediaItem.artist].filter(Boolean).join(" "));
  if (!cands.length) return null;

  const ranked = cands
    .map((c) => ({ c, s: scoreKuwo(c, mediaItem.title, mediaItem.artist, mediaItem.duration) }))
    .filter((x) => x.s >= 50)
    .sort((a, b) => b.s - a.s);
  if (!ranked.length) return null;

  const brs = BR_MAP[quality] || BR_MAP.standard;
  for (const cand of ranked.slice(0, 3)) {
    const rid = kuwoRid(cand.c);
    if (!rid) continue;
    for (const br of brs) {
      try {
        const got = await kuwoPlayUrl(rid, br);
        if (got) {
          return {
            url: got.url,
            bitrate: got.bitrate,
            format: got.format,
            matched: cand.c.SONGNAME + " - " + cand.c.ARTIST,
          };
        }
      } catch (e) {
        // 换下一个码率
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 插件主体                                                            */
/* ------------------------------------------------------------------ */

module.exports = {
  platform: "Qi Shui-H",
  author: "MusicFree 插件",
  version: "1.0.0",
  srcUrl: "https://raw.githubusercontent.com/992h/musicfree-plugins/main/QiShui-H.js",
  supportedSearchType: ["music", "artist"],
  supportedQualities: ["low", "standard", "high", "super"],
  defaultSearchType: "music",
  hints: {
    importMusicItem: [
      "https://www.qishui.com/track/6696534426169378817",
      "https://qishui.douyin.com/s/xxxxxx/",
      "6696534426169378817",
    ],
  },

  async search(keyword, page, type) {
    if (type === "artist") {
      const res = await searchMusic(keyword, page);
      const seen = new Set();
      const out = [];
      for (const item of res.data) {
        // 汽水的作者字段常是「A/B」「A&B」这种拼接，拆成单个艺人
        const names = String(item.artist || "")
          .split(/[/&、,，]/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (const name of names) {
          if (seen.has(name)) continue;
          seen.add(name);
          out.push({
            id: "artist:" + name,
            name,
            avatar: item.artwork,
            fans: 0,
            description: "汽水音乐艺人",
            platform: "Qi Shui-H",
          });
        }
      }
      return { isEnd: true, data: out.slice(0, 20) };
    }
    return searchMusic(keyword, page);
  },

  async getMediaSource(mediaItem, quality) {
    const q = ["low", "standard", "high", "super"].includes(quality) ? quality : "standard";

    let fallbackErr = null;
    try {
      const got = await resolveFromKuwo(mediaItem, q);
      if (got) {
        return {
          url: got.url,
          quality: q,
          headers: {
            "User-Agent": HEADERS_KUWO["User-Agent"],
            Referer: "https://www.kuwo.cn/",
            "Accept-Encoding": "identity",
          },
          maxAge: 3600,
        };
      }
    } catch (e) {
      fallbackErr = e;
    }

    // 兜底：汽水官方 30 秒试听
    try {
      const detail = await getTrackDetail(mediaItem.id);
      const preview = pickPreviewUrl(detail);
      if (preview) {
        return {
          url: preview,
          quality: "low",
          headers: {
            "User-Agent": HEADERS_MOBILE["User-Agent"],
            Referer: "https://www.qishui.com/",
            "Accept-Encoding": "identity",
          },
          maxAge: 1800,
        };
      }
    } catch (e) {
      fallbackErr = fallbackErr || e;
    }

    throw new Error(
      "没找到可播放的源（汽水音乐整曲需要登录会员，已尝试同名歌曲兜底）" +
        (fallbackErr ? "：" + fallbackErr.message : "")
    );
  },

  async getMusicInfo(mediaItem) {
    const detail = await getTrackDetail(mediaItem.id);
    const track = (detail.seo_track && detail.seo_track.track) || {};
    const album = track.album || {};
    return {
      id: String(mediaItem.id),
      title: track.name || mediaItem.title,
      artist: (track.artists || []).map((a) => a.name).join("/") || mediaItem.artist,
      album: album.name || mediaItem.album,
      artwork: pickCover(album.url_cover && album.url_cover.urls) || mediaItem.artwork,
      duration: Math.round((Number(track.duration) || 0) / 1000) || mediaItem.duration,
      platform: "Qi Shui-H",
    };
  },

  async getLyric(mediaItem) {
    const detail = await getTrackDetail(mediaItem.id);
    const lyric = detail.lyric || {};
    const rawLrc = krcToLrc(lyric.content);
    if (!rawLrc) return null;
    return {
      rawLrc,
      translation: "",
    };
  },

  async getMusicComments(mediaItem, page) {
    // 汽水网页接口只返回首屏热评，翻页直接结束
    if (page && page > 1) return { isEnd: true, data: [] };
    const detail = await getTrackDetail(mediaItem.id);
    const comments = (detail.comments && detail.comments.comments) || [];
    return {
      isEnd: true,
      data: comments.map((c) => ({
        id: String(c.id || ""),
        nickName: (c.user && (c.user.nickname || c.user.name)) || "汽水用户",
        avatar: (c.user && (c.user.avatar_url || c.user.avatar_thumb_url)) || undefined,
        comment: c.content || "",
      })),
    };
  },

  async getArtistWorks(artistItem, page, type) {
    if (page && page > 1) return { isEnd: true, data: [] };
    const name = artistItem.name || "";
    if (!name) return { isEnd: true, data: [] };
    const res = await searchMusic(name, 1);
    const list = res.data.filter((item) => norm(item.artist).includes(norm(name)));
    return { isEnd: true, data: list };
  },

  async importMusicItem(urlLike) {
    const raw = String(urlLike || "").trim();
    let trackId = "";

    const direct = /^(\d{10,})$/.exec(raw);
    if (direct) {
      trackId = direct[1];
    } else {
      const m = /qishui\.com\/track\/(\d{10,})/.exec(raw);
      if (m) trackId = m[1];
    }

    if (!trackId) {
      // 短链：跟随跳转拿真实地址
      try {
        const res = await axios.get(raw, {
          headers: {
            "User-Agent": HEADERS_MOBILE["User-Agent"],
          },
          timeout: 20000,
          maxRedirects: 5,
          validateStatus: () => true,
        });
        const fromUrl = /track\/(\d{10,})/.exec(String(res.request && res.request.res ? res.request.res.responseUrl : ""));
        const fromBody = /track\/(\d{10,})/.exec(String(res.data || "").slice(0, 200000));
        trackId = (fromUrl && fromUrl[1]) || (fromBody && fromBody[1]) || "";
      } catch (e) {
        trackId = "";
      }
    }
    if (!trackId) return null;

    const detail = await getTrackDetail(trackId);
    const track = (detail.seo_track && detail.seo_track.track) || {};
    const album = track.album || {};
    return {
      id: String(trackId),
      title: track.name || "",
      artist: (track.artists || []).map((a) => a.name).join("/"),
      album: album.name || "",
      artwork: pickCover(album.url_cover && album.url_cover.urls),
      duration: Math.round((Number(track.duration) || 0) / 1000),
      platform: "Qi Shui-H",
    };
  },
};
