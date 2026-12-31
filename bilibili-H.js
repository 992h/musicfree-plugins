"use strict";
/**
 * bilibili-H —— MusicFree 音源插件
 * 对接哔哩哔哩（bilibili.com）：搜索、播放、歌词（字幕）、排行榜、UP主、收藏夹、评论
 *
 * 用法：MusicFree → 侧边栏 → 插件管理 → 从本地文件安装，选择本文件
 * 想听高清音轨，可在插件「用户变量」里填 SESSDATA（不带的话最高 132K）
 */

const axios = require("axios");
const CryptoJS = require("crypto-js");
const he = require("he");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const REFERER = "https://www.bilibili.com/";

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function fixUrl(u) {
  if (!u) {
    return undefined;
  }
  const s = String(u);
  if (s.indexOf("//") === 0) {
    return "https:" + s;
  }
  if (s.indexOf("http://") === 0) {
    return "https://" + s.slice(7);
  }
  return s;
}

function stripTags(s) {
  if (!s) {
    return "";
  }
  const cleaned = String(s).replace(/<[^>]+>/g, "");
  try {
    return he.decode(cleaned);
  } catch (e) {
    return cleaned;
  }
}

/** "12:34" / "1:02:03" / 123 -> 秒 */
function durationToSec(d) {
  if (typeof d === "number") {
    return d;
  }
  if (typeof d === "string" && d.indexOf(":") >= 0) {
    let total = 0;
    d.split(":").forEach(function (part) {
      const n = parseInt(part, 10);
      total = total * 60 + (isNaN(n) ? 0 : n);
    });
    return total;
  }
  const n = parseInt(d, 10);
  return isNaN(n) ? 0 : n;
}

function secToDate(sec) {
  if (!sec) {
    return undefined;
  }
  try {
    return new Date(sec * 1000).toISOString().slice(0, 10);
  } catch (e) {
    return undefined;
  }
}

function msToLrcTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const m = Math.floor(total / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const cs = Math.floor((total % 1000) / 10);
  const pad = function (n, len) {
    let str = String(n);
    while (str.length < len) {
      str = "0" + str;
    }
    return str;
  };
  return pad(m, 2) + ":" + pad(s, 2) + "." + pad(cs, 2);
}

/** 读取用户变量里的 cookie（整串 cookie 或只填 SESSDATA 都行） */
function userCookie() {
  try {
    if (typeof env === "undefined" || !env.getUserVariables) {
      return "";
    }
    const vars = env.getUserVariables() || {};
    const raw = String(vars.cookie || vars.sessdata || "").trim();
    if (!raw) {
      return "";
    }
    const cleaned = raw.replace(/^cookie:\s*/i, "").replace(/;+\s*$/, "");
    if (cleaned.indexOf("=") > 0) {
      return cleaned;
    }
    return "SESSDATA=" + cleaned;
  } catch (e) {
    return "";
  }
}

function mergeCookies() {
  const map = {};
  for (let i = 0; i < arguments.length; i += 1) {
    String(arguments[i] || "")
      .split(";")
      .forEach(function (pair) {
        const idx = pair.indexOf("=");
        if (idx > 0) {
          const k = pair.slice(0, idx).trim();
          const v = pair.slice(idx + 1).trim();
          if (k) {
            map[k] = v;
          }
        }
      });
  }
  return Object.keys(map)
    .map(function (k) {
      return k + "=" + map[k];
    })
    .join("; ");
}

/* ------------------------------------------------------------------ */
/* 会话态：buvid 与 wbi 密钥（实例重建后会自动重新获取）                 */
/* ------------------------------------------------------------------ */

let buvidCache = null;
let wbiCache = null;

async function getBuvid() {
  if (buvidCache && buvidCache.b_3) {
    return buvidCache;
  }
  const res = await axios.get("https://api.bilibili.com/x/frontend/finger/spi", {
    headers: { "User-Agent": UA },
    timeout: 8000,
  });
  const d = (res.data && res.data.data) || {};
  buvidCache = { b_3: d.b_3 || "", b_4: d.b_4 || "" };
  return buvidCache;
}

async function cookieHeader() {
  let base = "";
  try {
    const b = await getBuvid();
    base = mergeCookies("buvid3=" + b.b_3, "buvid4=" + b.b_4);
  } catch (e) {
    base = "";
  }
  return mergeCookies(base, userCookie());
}

async function commonHeaders(extra) {
  const headers = {
    "User-Agent": UA,
    Referer: REFERER,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "zh-CN,zh;q=0.9",
  };
  const cookie = await cookieHeader();
  if (cookie) {
    headers.Cookie = cookie;
  }
  return Object.assign(headers, extra || {});
}

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33,
  9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26,
  17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34,
  44, 52,
];

function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map(function (n) {
    return orig.charAt(n);
  })
    .join("")
    .slice(0, 32);
}

function pickKey(url) {
  const s = String(url || "");
  return s.slice(s.lastIndexOf("/") + 1, s.lastIndexOf("."));
}

async function getWbiKeys(force) {
  const now = Date.now();
  if (!force && wbiCache && now - wbiCache.ts < 6 * 3600 * 1000) {
    return wbiCache;
  }
  const res = await axios.get("https://api.bilibili.com/x/web-interface/nav", {
    headers: { "User-Agent": UA },
    timeout: 8000,
  });
  const img = res.data && res.data.data && res.data.data.wbi_img;
  if (!img || !img.img_url || !img.sub_url) {
    throw new Error("拿不到 wbi 密钥，B站接口可能改了");
  }
  wbiCache = { imgKey: pickKey(img.img_url), subKey: pickKey(img.sub_url), ts: now };
  return wbiCache;
}

/** 对参数做 WBI 签名，返回可以直接拼到 url 后面的查询串 */
async function signQuery(params) {
  const keys = await getWbiKeys();
  const mixin = getMixinKey(keys.imgKey + keys.subKey);
  const merged = Object.assign({}, params, { wts: Math.round(Date.now() / 1000) });
  const query = Object.keys(merged)
    .sort()
    .map(function (k) {
      const raw = merged[k];
      const v = String(raw === undefined || raw === null ? "" : raw).replace(
        /[!'()*]/g,
        ""
      );
      return encodeURIComponent(k) + "=" + encodeURIComponent(v);
    })
    .join("&");
  const w_rid = CryptoJS.MD5(query + mixin).toString();
  return query + "&w_rid=" + w_rid;
}

async function getJson(url, extraHeaders, timeout) {
  const res = await axios.get(url, {
    headers: await commonHeaders(extraHeaders),
    timeout: timeout || 12000,
  });
  return res.data;
}

/* ------------------------------------------------------------------ */
/* 媒体对象格式化                                                       */
/* ------------------------------------------------------------------ */

function formatVideo(v) {
  const bvid = v.bvid || "";
  const aid = v.aid || v.avid;
  return {
    id: bvid || String(aid),
    aid: aid,
    bvid: bvid || undefined,
    title: stripTags(v.title),
    artist: stripTags(v.author || (v.owner && v.owner.name) || "哔哩哔哩"),
    album: "哔哩哔哩",
    artwork: fixUrl(v.pic),
    duration: durationToSec(v.duration !== undefined ? v.duration : v.length),
    date: secToDate(v.pubdate || v.pubdate_ts),
    playCount: v.play,
    description: v.description ? stripTags(v.description).slice(0, 300) : undefined,
  };
}

function formatArtist(u) {
  return {
    id: String(u.mid),
    name: stripTags(u.uname || u.name),
    fans: u.fans,
    description: stripTags(u.usign || u.sign || ""),
    avatar: fixUrl(u.upic || u.face),
    worksNum: u.videos,
  };
}

/* ------------------------------------------------------------------ */
/* 搜索                                                                */
/* ------------------------------------------------------------------ */

async function searchBili(keyword, page, searchType) {
  const query = await signQuery({
    search_type: searchType,
    keyword: keyword,
    page: page,
    page_size: 20,
    platform: "pc",
    web_location: 1430654,
  });
  const url =
    "https://api.bilibili.com/x/web-interface/wbi/search/type?" + query;
  let data = await getJson(url, { Referer: "https://search.bilibili.com/" }, 12000);
  if (!data || data.code !== 0) {
    // 个别情况下 WBI 接口会被风控，退回老接口再试一次
    const fallback =
      "https://api.bilibili.com/x/web-interface/search/type?search_type=" +
      encodeURIComponent(searchType) +
      "&keyword=" +
      encodeURIComponent(keyword) +
      "&page=" +
      page +
      "&page_size=20";
    data = await getJson(fallback, { Referer: "https://search.bilibili.com/" }, 12000);
  }
  if (!data || data.code !== 0) {
    throw new Error("B站搜索失败：" + ((data && data.message) || "未知错误"));
  }
  const d = data.data || {};
  return {
    total: d.numResults || 0,
    list: d.result || [],
  };
}

async function searchMusic(keyword, page) {
  const r = await searchBili(keyword, page, "video");
  const data = r.list
    .filter(function (v) {
      return v && (v.bvid || v.aid);
    })
    .map(formatVideo);
  return {
    isEnd: r.total <= page * 20 || r.list.length === 0,
    data: data,
  };
}

async function searchArtist(keyword, page) {
  const r = await searchBili(keyword, page, "bili_user");
  const data = r.list
    .filter(function (u) {
      return u && u.mid;
    })
    .map(formatArtist);
  return {
    isEnd: r.total <= page * 20 || r.list.length === 0,
    data: data,
  };
}

/* ------------------------------------------------------------------ */
/* 视频详情 / 分P                                                       */
/* ------------------------------------------------------------------ */

async function getVideoView(bvid, aid) {
  const params = bvid ? { bvid: bvid } : { aid: aid };
  const res = await axios.get("https://api.bilibili.com/x/web-interface/view", {
    headers: await commonHeaders(),
    params: params,
    timeout: 10000,
  });
  const d = res.data;
  if (!d || d.code !== 0 || !d.data) {
    throw new Error("获取视频信息失败：" + ((d && d.message) || "未知错误"));
  }
  return d.data;
}

/* ------------------------------------------------------------------ */
/* 音源                                                               */
/* ------------------------------------------------------------------ */

const AUDIO_ID_RANK = {
  30216: 0, // 64K
  30232: 1, // 132K
  30280: 2, // 192K
  30250: 3, // 杜比
  30251: 4, // Hi-Res
};

function pickAudio(audios, quality) {
  const list = audios.slice().sort(function (a, b) {
    const ra = AUDIO_ID_RANK[a.id] === undefined ? 1 : AUDIO_ID_RANK[a.id];
    const rb = AUDIO_ID_RANK[b.id] === undefined ? 1 : AUDIO_ID_RANK[b.id];
    if (ra !== rb) {
      return ra - rb;
    }
    return (a.bandwidth || 0) - (b.bandwidth || 0);
  });
  const indexMap = { low: 0, standard: 1, high: 2, super: list.length - 1 };
  let idx = indexMap[quality];
  if (typeof idx !== "number") {
    idx = 2;
  }
  if (idx > list.length - 1) {
    idx = list.length - 1;
  }
  if (idx < 0) {
    idx = 0;
  }
  return list[idx];
}

function maxAgeFromUrl(u) {
  const m = /[?&]deadline=(\d+)/.exec(String(u || ""));
  if (m) {
    const left = parseInt(m[1], 10) - Math.floor(Date.now() / 1000) - 180;
    if (left > 60) {
      return left;
    }
    return 60;
  }
  return 3600;
}

async function fetchPlayUrl(bvid, aid, cid) {
  const idPart = bvid ? { bvid: bvid } : { avid: aid };
  const params = Object.assign({ cid: cid, fnval: 16, fnver: 0, fourk: 1 }, idPart);
  try {
    const query = await signQuery(params);
    const data = await getJson(
      "https://api.bilibili.com/x/player/wbi/playurl?" + query,
      null,
      12000
    );
    if (data && data.code === 0) {
      return data;
    }
    throw new Error((data && data.message) || "playurl 失败");
  } catch (e) {
    // 回退：不带 WBI 的旧接口
    const res = await axios.get("https://api.bilibili.com/x/player/playurl", {
      headers: await commonHeaders(),
      params: params,
      timeout: 12000,
    });
    const data = res.data;
    if (!data || data.code !== 0) {
      throw new Error("获取音源失败：" + ((data && data.message) || "未知错误"));
    }
    return data;
  }
}

async function getMediaSource(musicItem, quality) {
  const item = musicItem || {};
  let bvid = item.bvid;
  let aid = item.aid;
  let cid = item.cid;

  if (!cid || (!bvid && !aid)) {
    const view = await getVideoView(bvid, aid);
    bvid = bvid || view.bvid;
    aid = aid || view.aid;
    cid = cid || view.cid;
  }

  const data = await fetchPlayUrl(bvid, aid, cid);
  const body = data.data || {};

  let url;
  let usedQuality = "high";
  if (body.dash && body.dash.audio && body.dash.audio.length) {
    const chosen = pickAudio(body.dash.audio, quality);
    url = chosen.baseUrl || chosen.base_url;
    const rank = AUDIO_ID_RANK[chosen.id];
    usedQuality =
      rank === 0
        ? "low"
        : rank === 1
        ? "standard"
        : rank === 2
        ? "high"
        : "super";
  } else if (body.durl && body.durl.length) {
    url = body.durl[0].url;
    usedQuality = "standard";
  }

  if (!url) {
    return null;
  }

  return {
    url: url,
    quality: usedQuality,
    maxAge: maxAgeFromUrl(url),
    headers: {
      "User-Agent": UA,
      Referer: REFERER,
      Origin: "https://www.bilibili.com",
      Accept: "*/*",
    },
  };
}

/* ------------------------------------------------------------------ */
/* 歌曲详情 / 歌词                                                     */
/* ------------------------------------------------------------------ */

async function getMusicInfo(musicItem) {
  const item = musicItem || {};
  const view = await getVideoView(item.bvid, item.aid);
  const pages = view.pages || [];
  let cid = item.cid || view.cid;
  let duration = durationToSec(view.duration);
  if (item.cid && pages.length > 1) {
    const page = pages.find(function (p) {
      return p.cid === item.cid;
    });
    if (page) {
      duration = durationToSec(page.duration);
    }
  }
  return {
    title: stripTags(view.title),
    artist: stripTags((view.owner && view.owner.name) || "哔哩哔哩"),
    artwork: fixUrl(view.pic),
    duration: duration,
    date: secToDate(view.pubdate),
    cid: cid,
    aid: view.aid,
    bvid: view.bvid,
    description: view.desc ? stripTags(view.desc).slice(0, 300) : undefined,
  };
}

async function getLyric(musicItem) {
  const item = musicItem || {};
  let aid = item.aid;
  let cid = item.cid;

  if (!aid || !cid) {
    const view = await getVideoView(item.bvid, aid);
    aid = aid || view.aid;
    cid = cid || view.cid;
  }

  try {
    const query = await signQuery({ aid: aid, cid: cid });
    const data = await getJson(
      "https://api.bilibili.com/x/player/wbi/v2?" + query,
      null,
      10000
    );
    const subtitle = data && data.data && data.data.subtitle;
    const list = (subtitle && subtitle.subtitles) || [];
    if (!list.length) {
      return null;
    }
    const target =
      list.find(function (x) {
        return /zh/i.test(x.lan || "");
      }) || list[0];
    const subUrl = fixUrl(target.subtitle_url);
    if (!subUrl) {
      return null;
    }
    const subRes = await axios.get(subUrl, {
      headers: { "User-Agent": UA, Referer: REFERER },
      timeout: 10000,
    });
    const body = (subRes.data && subRes.data.body) || [];
    if (!body.length) {
      return null;
    }
    const lrc = body
      .map(function (line) {
        const t = Math.round((line.from || 0) * 1000);
        return "[" + msToLrcTime(t) + "]" + String(line.content || "").trim();
      })
      .join("\n");
    return { rawLrc: lrc };
  } catch (e) {
    // 字幕需要登录才有，拿不到就当作没有歌词
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 导入单曲 / 导入歌单（收藏夹）                                        */
/* ------------------------------------------------------------------ */

function parseVideoRef(text) {
  const s = String(text || "").trim();
  const result = { bvid: undefined, aid: undefined, page: 1 };
  const bv = /(BV[0-9A-Za-z]{10})/.exec(s);
  if (bv) {
    result.bvid = bv[1];
  }
  if (!result.bvid) {
    const av = /av(\d+)/i.exec(s) || /[?&]aid=(\d+)/.exec(s);
    if (av) {
      result.aid = parseInt(av[1], 10);
    }
  }
  const p = /[?&]p=(\d+)/.exec(s);
  if (p) {
    result.page = parseInt(p[1], 10);
  }
  if (!result.bvid && !result.aid) {
    return null;
  }
  return result;
}

async function importMusicItem(urlLike) {
  let text = String(urlLike || "").trim();
  // 短链 b23.tv 跟随跳转后再解析
  if (/b23\.tv|bili2233\.cn/i.test(text) && !/(BV[0-9A-Za-z]{10})/i.test(text)) {
    try {
      const res = await axios.get(text, {
        headers: { "User-Agent": UA },
        timeout: 10000,
      });
      const finalUrl =
        (res.request && (res.request.responseURL || res.request.resUrl)) || "";
      if (finalUrl) {
        text = finalUrl;
      }
    } catch (e) {
      // 忽略，继续按原串解析
    }
  }
  const ref = parseVideoRef(text);
  if (!ref) {
    return null;
  }
  const view = await getVideoView(ref.bvid, ref.aid);
  const pages = view.pages || [];
  const page = pages[ref.page - 1] || pages[0] || {};
  return {
    id: (view.bvid || String(view.aid)) + "_" + (page.cid || view.cid),
    aid: view.aid,
    bvid: view.bvid,
    cid: page.cid || view.cid,
    title: pages.length > 1 && page.part ? page.part : stripTags(view.title),
    artist: stripTags((view.owner && view.owner.name) || "哔哩哔哩"),
    album: "哔哩哔哩",
    artwork: fixUrl(view.pic),
    duration: durationToSec(pages.length > 1 ? page.duration : view.duration),
  };
}

async function getFavoriteList(mediaId) {
  const result = [];
  let page = 1;
  while (true) {
    const res = await axios.get(
      "https://api.bilibili.com/x/v3/fav/resource/list",
      {
        headers: await commonHeaders(),
        params: {
          media_id: mediaId,
          platform: "web",
          ps: 20,
          pn: page,
          keyword: "",
          order: "mtime",
          type: 0,
          tid: 0,
        },
        timeout: 12000,
      }
    );
    const d = res.data;
    if (!d || d.code !== 0) {
      if (page === 1) {
        throw new Error("导入收藏夹失败：" + ((d && d.message) || "未知错误"));
      }
      break;
    }
    const medias = (d.data && d.data.medias) || [];
    medias.forEach(function (m) {
      if (!m || !(m.bvid || m.id)) {
        return;
      }
      result.push({
        id: m.bvid || String(m.id),
        aid: m.id,
        bvid: m.bvid,
        title: stripTags(m.title),
        artist: stripTags((m.upper && m.upper.name) || "哔哩哔哩"),
        album: "哔哩哔哩",
        artwork: fixUrl(m.cover),
        duration: durationToSec(m.duration),
      });
    });
    if (!d.data || !d.data.has_more) {
      break;
    }
    page += 1;
    if (page > 50) {
      break;
    }
  }
  return result;
}

async function importPlaylist(urlLike) {
  const s = String(urlLike || "").trim();
  let id;
  if (/^\s*\d+\s*$/.test(s)) {
    id = s.replace(/\s/g, "");
  }
  if (!id) {
    const m =
      /[?&]fid=(\d+)/.exec(s) ||
      /\/playlist\/pl(\d+)/i.exec(s) ||
      /\/list\/ml(\d+)/i.exec(s);
    if (m) {
      id = m[1];
    }
  }
  if (!id) {
    return null;
  }
  const list = await getFavoriteList(id);
  if (!list.length) {
    return null;
  }
  return list;
}

/* ------------------------------------------------------------------ */
/* 排行榜 / 每周必看 / 入站必刷 / 热门                                  */
/* ------------------------------------------------------------------ */

const ICON_WEEKLY =
  "https://s1.hdslb.com/bfs/static/jinkela/popular/assets/icon_weekly.png";
const ICON_RANK =
  "https://s1.hdslb.com/bfs/static/jinkela/popular/assets/icon_rank.png";
const ICON_HISTORY =
  "https://s1.hdslb.com/bfs/static/jinkela/popular/assets/icon_history.png";
const ICON_HOT =
  "https://s1.hdslb.com/bfs/static/jinkela/popular/assets/icon_popular.png";

async function getTopLists() {
  const weekly = { title: "每周必看", data: [] };
  try {
    const res = await axios.get(
      "https://api.bilibili.com/x/web-interface/popular/series/list",
      { headers: { "User-Agent": UA }, timeout: 10000 }
    );
    const list = (res.data && res.data.data && res.data.data.list) || [];
    weekly.data = list.slice(0, 8).map(function (e) {
      return {
        id: "series:" + e.number,
        title: e.subject,
        description: e.name,
        coverImg: ICON_WEEKLY,
      };
    });
  } catch (e) {
    // 拿不到就少一个分组
  }

  const hot = {
    title: "热门",
    data: [
      {
        id: "popular",
        title: "综合热门",
        coverImg: ICON_HOT,
      },
      {
        id: "precious",
        title: "入站必刷",
        coverImg: ICON_HISTORY,
      },
    ],
  };

  const boardKeys = [
    { id: "ranking:0:all", title: "全站" },
    { id: "ranking:3:all", title: "音乐" },
    { id: "ranking:1:all", title: "动画" },
    { id: "ranking:119:all", title: "鬼畜" },
    { id: "ranking:129:all", title: "舞蹈" },
    { id: "ranking:4:all", title: "游戏" },
    { id: "ranking:36:all", title: "知识" },
    { id: "ranking:188:all", title: "科技" },
    { id: "ranking:234:all", title: "运动" },
    { id: "ranking:223:all", title: "汽车" },
    { id: "ranking:160:all", title: "生活" },
    { id: "ranking:211:all", title: "美食" },
    { id: "ranking:217:all", title: "动物圈" },
    { id: "ranking:155:all", title: "时尚" },
    { id: "ranking:5:all", title: "娱乐" },
    { id: "ranking:181:all", title: "影视" },
  ];
  const board = {
    title: "排行榜",
    data: boardKeys.map(function (b) {
      return Object.assign({}, b, { coverImg: ICON_RANK });
    }),
  };

  const result = [];
  if (weekly.data.length) {
    result.push(weekly);
  }
  result.push(hot);
  result.push(board);
  return result;
}

async function getTopListDetail(topListItem) {
  const item = topListItem || {};
  const id = String(item.id || "");
  let url = "";
  const parts = id.split(":");

  if (parts[0] === "ranking") {
    url =
      "https://api.bilibili.com/x/web-interface/ranking/v2?rid=" +
      parts[1] +
      "&type=" +
      (parts[2] || "all");
  } else if (parts[0] === "series") {
    url =
      "https://api.bilibili.com/x/web-interface/popular/series/one?number=" +
      parts[1];
  } else if (id === "popular") {
    url = "https://api.bilibili.com/x/web-interface/popular?ps=20&pn=1";
  } else if (id === "precious") {
    url =
      "https://api.bilibili.com/x/web-interface/popular/precious?page_size=100&page=1";
  } else {
    return Object.assign({}, item, { musicList: [] });
  }

  const data = await getJson(url, null, 12000);
  const list =
    (data && data.data && (data.data.list ||
      (data.data.rank && data.data.rank.list))) ||
    [];
  return Object.assign({}, item, {
    musicList: list
      .filter(function (v) {
        return v && (v.bvid || v.aid);
      })
      .map(formatVideo),
  });
}

/* ------------------------------------------------------------------ */
/* UP 主作品                                                           */
/* ------------------------------------------------------------------ */

/** 兜底：按 UP 名搜索视频，再按 mid 过滤出该作者的作品 */
async function artistWorksBySearch(artistName, mid, page) {
  const r = await searchBili(artistName, page, "video");
  const list = r.list.filter(function (v) {
    return v && String(v.mid) === String(mid) && (v.bvid || v.aid);
  });
  return {
    isEnd: r.total <= page * 20 || r.list.length === 0,
    data: list.map(formatVideo),
  };
}

async function getArtistWorks(artistItem, page, type) {
  const artist = artistItem || {};
  const mid = artist.id;
  const params = {
    mid: mid,
    ps: 30,
    tid: 0,
    pn: page,
    keyword: "",
    order: "pubdate",
    platform: "web",
    web_location: 1550101,
    dm_img_list: "[]",
    dm_img_str: "V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ",
    dm_cover_img_str:
      "QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwICgweDAwMDAzRTlCKSBEaXJlY3QzRDExIHZzXzVfMCBwc181XzAsIEQzRDExKUdvb2dsZSBJbmMuIChJbnRlbC",
    dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
  };

  // 注意：这里不要带 Origin 头，否则 B站 space 接口会直接返回 412
  const query = await signQuery(params);
  let data;
  try {
    data = await getJson(
      "https://api.bilibili.com/x/space/wbi/arc/search?" + query,
      { Referer: "https://space.bilibili.com/" + mid + "/video" },
      12000
    );
  } catch (e) {
    data = null;
  }

  if (!data || data.code !== 0) {
    // B站对 space 接口风控很严（-352 / 412），退回"按 UP 名搜索 + 按 mid 过滤"
    return await artistWorksBySearch(artist.name, mid, page);
  }
  const list = (data.data && data.data.list && data.data.list.vlist) || [];
  const pageInfo = (data.data && data.data.page) || {};
  return {
    isEnd: (pageInfo.pn || page) * (pageInfo.ps || 30) >= (pageInfo.count || 0),
    data: list
      .filter(function (v) {
        return v && (v.bvid || v.aid);
      })
      .map(function (v) {
        return formatVideo(Object.assign({}, v, { author: artist.name }));
      }),
  };
}

/* ------------------------------------------------------------------ */
/* 评论                                                               */
/* ------------------------------------------------------------------ */

function formatComment(c) {
  return {
    id: String(c.rpid || c.rpid_str || ""),
    nickName: (c.member && c.member.uname) || "哔哩哔哩用户",
    avatar: fixUrl(c.member && c.member.avatar),
    comment: (c.content && c.content.message) || "",
    like: c.like,
    createAt: c.ctime ? c.ctime * 1000 : undefined,
    location:
      c.reply_control && c.reply_control.location
        ? String(c.reply_control.location).replace(/^IP属地[：:]\s*/, "")
        : undefined,
    replies: (c.replies || []).slice(0, 3).map(function (r) {
      return {
        id: String(r.rpid || ""),
        nickName: (r.member && r.member.uname) || "哔哩哔哩用户",
        avatar: fixUrl(r.member && r.member.avatar),
        comment: (r.content && r.content.message) || "",
        like: r.like,
        createAt: r.ctime ? r.ctime * 1000 : undefined,
      };
    }),
  };
}

async function getMusicComments(musicItem, page) {
  const item = musicItem || {};
  const aid = item.aid;
  if (!aid) {
    return { isEnd: true, data: [] };
  }
  try {
    const res = await axios.get("https://api.bilibili.com/x/v2/reply", {
      headers: await commonHeaders(),
      params: { oid: aid, type: 1, pn: page, ps: 20, sort: 2 },
      timeout: 10000,
    });
    const data = res.data;
    if (!data || data.code !== 0) {
      return { isEnd: true, data: [] };
    }
    const d = data.data || {};
    const replies = d.replies || [];
    const total = (d.page && (d.page.acount || d.page.count)) || 0;
    return {
      isEnd: replies.length === 0 || page * 20 >= total,
      data: replies.filter(Boolean).map(formatComment),
    };
  } catch (e) {
    return { isEnd: true, data: [] };
  }
}

/* ------------------------------------------------------------------ */
/* 插件导出                                                            */
/* ------------------------------------------------------------------ */

module.exports = {
  platform: "bilibili-H",
  author: "MusicFree 插件",
  version: "1.0.0",
  supportedSearchType: ["music", "artist"],

  userVariables: [
    {
      key: "cookie",
      name: "Cookie（可选）",
      hint: "填 SESSDATA 或整串 cookie，用于 192K/无损音轨和字幕歌词；不填也能听 132K",
    },
  ],

  hints: {
    importMusicItem: [
      "支持 BV 号、av 号、视频完整链接，例如 https://www.bilibili.com/video/BV1xx411c7mD",
      "多P视频在链接后面加 ?p=2 可直接导入对应分P",
      "短链 b23.tv 也可以，会自动跟随跳转",
    ],
    importPlaylist: [
      "支持收藏夹链接（含 fid=xxx 或 /playlist/plxxx）或直接输入收藏夹 ID",
      "B站现在要求登录才能读收藏夹，请先在插件「用户变量」里填 SESSDATA",
      "收藏夹较大时导入会慢一些，请耐心等",
    ],
  },

  async search(query, page, type) {
    if (type === "music" || type === "album" || type === "lyric") {
      return await searchMusic(query, page);
    }
    if (type === "artist") {
      return await searchArtist(query, page);
    }
    return { isEnd: true, data: [] };
  },

  getMediaSource: getMediaSource,
  getMusicInfo: getMusicInfo,
  getLyric: getLyric,
  importMusicItem: importMusicItem,
  importPlaylist: importPlaylist,
  getTopLists: getTopLists,
  getTopListDetail: getTopListDetail,
  getArtistWorks: getArtistWorks,
  getMusicComments: getMusicComments,

  /** 多P视频当作"专辑"展开成分P列表 */
  async getAlbumInfo(albumItem) {
    const item = albumItem || {};
    const view = await getVideoView(item.bvid, item.aid);
    const pages = view.pages || [];
    if (!pages.length) {
      return { musicList: [item] };
    }
    return {
      musicList: pages.map(function (p) {
        return {
          id: (view.bvid || String(view.aid)) + "_" + p.cid,
          aid: view.aid,
          bvid: view.bvid,
          cid: p.cid,
          title: pages.length > 1 ? p.part : stripTags(view.title),
          artist: stripTags((view.owner && view.owner.name) || "哔哩哔哩"),
          album: "哔哩哔哩",
          artwork: fixUrl(view.pic),
          duration: durationToSec(p.duration),
        };
      }),
    };
  },
};
