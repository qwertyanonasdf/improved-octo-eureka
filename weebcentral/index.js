// Weeb Central source for Sumizuri.
// Weeb Central has no JSON API, so every call reads the HTML fragments the site
// itself loads with htmx:
//   search   GET /search/data?...            -> <article> cards
//   details  GET /series/{id}/{slug}         -> series page
//   chapters GET /series/{id}/full-chapter-list
//   pages    GET /chapters/{id}/images?...   -> <img> tags of the long-strip reader

const BASE = 'https://weebcentral.com';
const PAGE_SIZE = 32;
const ULID = '[0-9A-Za-z]{26}';

const manager = App.createRequestManager({ rateLimit: { requestsPerSecond: 3 } });

// ---------------------------------------------------------------- filters ---

const GENRES = [
  'Action', 'Adult', 'Adventure', 'Comedy', 'Doujinshi', 'Drama', 'Ecchi', 'Fantasy',
  'Gender Bender', 'Harem', 'Hentai', 'Historical', 'Horror', 'Isekai', 'Josei', 'Lolicon',
  'Martial Arts', 'Mature', 'Mecha', 'Mystery', 'Psychological', 'Romance', 'School Life',
  'Sci-fi', 'Seinen', 'Shotacon', 'Shoujo', 'Shoujo Ai', 'Shounen', 'Shounen Ai',
  'Slice of Life', 'Smut', 'Sports', 'Supernatural', 'Tragedy', 'Yaoi', 'Yuri', 'Other',
];
const TYPES = ['Manga', 'Manhwa', 'Manhua', 'OEL'];
const STATUSES = ['Ongoing', 'Complete', 'Hiatus', 'Canceled'];

// sort id -> [site sort, site order]
const SORTS = {
  best: ['Best Match', 'Descending', 'Best match'],
  alpha: ['Alphabet', 'Ascending', 'Alphabetical'],
  popularity: ['Popularity', 'Descending', 'Popularity'],
  subscribers: ['Subscribers', 'Descending', 'Subscribers'],
  added: ['Recently Added', 'Descending', 'Recently added'],
  latest: ['Latest Updates', 'Descending', 'Latest updates'],
};

const FEEDS = {
  popular: 'popularity',
  latest: 'latest',
  new: 'added',
};

// ---------------------------------------------------------------- helpers ---

function clean(text) {
  return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function fetchText(url, referer) {
  const RETRY_STATUS = [429, 500, 502, 503, 504];
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await sleep(attempt * 1200);
    const response = await manager.schedule(
      App.createRequest({
        url: url,
        method: 'GET',
        headers: {
          Referer: referer || BASE + '/',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      })
    );
    const status = response.status;
    if (status >= 400) {
      lastError = new Error('Weeb Central answered HTTP ' + status + ' for ' + url);
      lastError.status = status;
      if (RETRY_STATUS.indexOf(status) >= 0) continue;
      throw lastError;
    }
    const data = response.data;
    return typeof data === 'string' ? data : data == null ? '' : String(data);
  }
  throw lastError;
}

// Labels the site prints inside the title link, such as "Official".
const BADGE_WORDS = '(?:[Oo]fficial|OFFICIAL)';
const BADGE_LEAD = new RegExp(
  '^[\\[(\\u3010\\uff08]?\\s*' + BADGE_WORDS + '\\s*[\\])\\u3011\\uff09]?' +
    '(?:[\\s\\u00a0\\u200b:\\uff1a|\\u00b7\\u2022\\-\\u2013\\u2014]+|(?=[A-Z0-9\\u0080-\\uffff]))(?=\\S)'
);
const BADGE_TRAIL = new RegExp(
  '[\\s\\u00a0\\-\\u2013\\u2014|:]*[\\[(\\u3010\\uff08]\\s*' + BADGE_WORDS + '\\s*[\\])\\u3011\\uff09]$'
);

function stripBadges(title) {
  let value = clean(String(title == null ? '' : title).replace(/[\u200b\u00a0]/g, ' '));
  for (let i = 0; i < 4; i += 1) {
    let next = value.replace(BADGE_LEAD, '').replace(BADGE_TRAIL, '');
    next = clean(next);
    if (!next || next === value) break;
    value = next;
  }
  return value;
}

function splitWords(text) {
  return String(text || '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(function (word) { return word; });
}

function normalizeTitle(text) {
  return splitWords(text).join('').toLowerCase();
}

// 0..100: how closely a result title matches what was typed.
function titleScore(title, query) {
  const titleWords = splitWords(title).map(function (word) { return word.toLowerCase(); });
  const queryWords = splitWords(query).map(function (word) { return word.toLowerCase(); });
  if (!titleWords.length || !queryWords.length) return 0;
  const titleJoined = titleWords.join('');
  const queryJoined = queryWords.join('');
  if (titleJoined === queryJoined) return 100;

  const present = {};
  titleWords.forEach(function (word) { present[word] = true; });
  let hits = 0;
  queryWords.forEach(function (word) { if (present[word]) hits += 1; });

  let score = (hits / queryWords.length) * 60 + (hits / titleWords.length) * 20;
  if (titleJoined.indexOf(queryJoined) >= 0 || queryJoined.indexOf(titleJoined) >= 0) score += 15;
  return Math.min(score, 99);
}

// The search words, whichever field the app puts them in, with odd characters
// (zero-width, full-width brackets and so on) turned into plain ones.
function readQuery(request) {
  const req = request || {};
  const raw = [req.title, req.query, req.text, req.search, req.keyword, req.q].filter(function (value) {
    return typeof value === 'string' && clean(value);
  })[0] || '';
  let value = String(raw).replace(/[\u200b-\u200d\u2060\ufeff]/g, '');
  try {
    value = value.normalize('NFKC');
  } catch (e) {
    // normalize is not available, keep the text as it is
  }
  return clean(value);
}

const LEADING_WORDS = ['the', 'a', 'an', 'my', 'our', 'your', 'his', 'her', 'their', 'its', 'of', 'to', 'in', 'on', 'and'];
const MAX_VARIANTS = 8;

// Other ways to write the same search. The site is picky about the exact
// words, so a title typed a little differently can return nothing.
function queryVariants(text) {
  const words = splitWords(text);
  const out = [];
  const seen = {};
  seen[clean(text).toLowerCase()] = true;

  function add(value) {
    const query = clean(value);
    const key = query.toLowerCase();
    if (query && !seen[key]) {
      seen[key] = true;
      out.push(query);
    }
  }

  add(clean(String(text).replace(/\s*[(\[][^)\]]*[)\]]\s*/g, ' ')));
  add(words.join(' '));
  add(words.map(function (word) {
    return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
  }).join(' '));
  if (words.length >= 2 && LEADING_WORDS.indexOf(words[0].toLowerCase()) >= 0) {
    add(words.slice(1).join(' '));
  }
  if (words.length >= 1) add('[' + words.join(' ') + ']');
  if (words.length >= 3) {
    add(words.slice(1).join(' '));
    add(words.slice(0, -1).join(' '));
  }
  if (words.length >= 2) {
    const longest = words.slice().sort(function (x, y) { return y.length - x.length; })[0];
    if (longest.length >= 4) add(longest);
  }
  return out.slice(0, MAX_VARIANTS);
}

function absolute(url) {
  const value = clean(url);
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (value.indexOf('//') === 0) return 'https:' + value;
  if (value.charAt(0) === '/') return BASE + value;
  return BASE + '/' + value;
}

function coverFor(id) {
  return 'https://temp.compsci88.com/cover/fallback/' + id + '.jpg';
}

// A mangaId is "<ULID>/<slug>" (slug is optional).
function splitMangaId(mangaId) {
  const parts = String(mangaId || '').split('/');
  const id = parts[0];
  if (!new RegExp('^' + ULID + '$').test(id)) {
    throw new Error('Not a Weeb Central series id: ' + mangaId);
  }
  const slug = parts.slice(1).join('/');
  return { id: id, slug: slug };
}

function seriesFromHref(href) {
  const match = String(href || '').match(new RegExp('/series/(' + ULID + ')(?:/([^/?#]+))?'));
  if (!match) return null;
  return { id: match[1], slug: match[2] || '' };
}

function chapterIdFromHref(href) {
  const match = String(href || '').match(new RegExp('/chapters/(' + ULID + ')'));
  return match ? match[1] : null;
}

function mangaIdOf(series) {
  return series.slug ? series.id + '/' + series.slug : series.id;
}

function adultSetting() {
  try {
    const value = clean(App.getSourceSetting('adult'));
    if (value === 'True' || value === 'False' || value === 'Any') return value;
  } catch (e) {
    // setting not available, use the default
  }
  return 'Any';
}

// Splits a facet into the values to send as included_*.
// A facet can only be "included", so an exclusion becomes "everything except".
function resolveFacet(all, included, excluded) {
  let values = included.length ? included.slice() : null;
  if (excluded.length) {
    values = (values || all).filter(function (value) {
      return excluded.indexOf(value) === -1;
    });
    if (!values.length) return { empty: true, values: [] };
  }
  return { empty: false, values: values || [] };
}

function splitTags(list) {
  const out = { genre: [], type: [], status: [] };
  (list || []).forEach(function (tag) {
    const id = String((tag && tag.id) || '');
    const index = id.indexOf(':');
    if (index < 0) return;
    const kind = id.slice(0, index);
    const value = id.slice(index + 1);
    if (out[kind] && value && out[kind].indexOf(value) === -1) out[kind].push(value);
  });
  return out;
}

function buildSearchUrl(request, offset) {
  const text = readQuery(request);
  let sortKey = request.sortId && SORTS[request.sortId] ? request.sortId : null;
  if (!sortKey && !text && request.feed && FEEDS[request.feed]) sortKey = FEEDS[request.feed];
  if (!sortKey) sortKey = text ? 'best' : 'popularity';
  // "Best Match" ranks by the search words, so it means nothing without them.
  if (sortKey === 'best' && !text) sortKey = 'popularity';

  const params = [
    ['limit', String(PAGE_SIZE)],
    ['offset', String(offset)],
    ['sort', SORTS[sortKey][0]],
    ['order', SORTS[sortKey][1]],
    ['official', 'Any'],
    ['anime', 'Any'],
    ['adult', adultSetting()],
    ['display_mode', 'Full Display'],
  ];
  if (text) params.push(['text', text]);

  const included = splitTags(request.includedTags);
  const excluded = splitTags(request.excludedTags);

  const types = resolveFacet(TYPES, included.type, excluded.type);
  const statuses = resolveFacet(STATUSES, included.status, excluded.status);
  if (types.empty || statuses.empty) return null;

  included.genre.forEach(function (value) { params.push(['included_tag', value]); });
  excluded.genre.forEach(function (value) { params.push(['excluded_tag', value]); });
  types.values.forEach(function (value) { params.push(['included_type', value]); });
  statuses.values.forEach(function (value) { params.push(['included_status', value]); });

  return BASE + '/search/data?' + params.map(function (pair) {
    return encodeURIComponent(pair[0]) + '=' + encodeURIComponent(pair[1]);
  }).join('&');
}

// ------------------------------------------------------- search result list ---

function parseSearchResults(html) {
  const $ = cheerio.load(html);
  const results = [];
  const seen = {};
  let cards = 0;

  function add(series, title, image) {
    if (!series || seen[series.id]) return;
    const name = clean(title);
    if (!name) return;
    seen[series.id] = true;
    results.push({
      mangaId: mangaIdOf(series),
      title: name,
      image: image || coverFor(series.id),
    });
  }

  function cardImage(root) {
    const img = root.find('img').first();
    let src = clean(img.attr('src') || img.attr('data-src'));
    if (!src) {
      const srcset = clean(root.find('source').first().attr('srcset'));
      src = srcset.split(/\s+/)[0];
    }
    return src ? absolute(src) : '';
  }

  $('article').each(function (_, element) {
    const card = $(element);
    card.find('[class*="badge"]').remove();
    card.find('span, div, small, label, strong, b, em, i').each(function (__, node) {
      const own = $(node);
      if (!own.children().length && /^(official|adult)$/i.test(clean(own.text()))) own.remove();
    });
    let series = null;
    let longest = '';
    card.find('a[href*="/series/"]').each(function (__, anchor) {
      const found = seriesFromHref($(anchor).attr('href'));
      if (!found) return;
      if (!series) series = found;
      const text = clean($(anchor).text());
      if (text.length > longest.length) longest = text;
    });
    if (!series) return;
    cards += 1;

    // The cover's alt ("<title> cover") is the cleanest title. Link and heading
    // text can also hold badges such as "Official".
    let title = '';
    card.find('img').each(function (__, img) {
      if (title) return;
      const alt = clean($(img).attr('alt'));
      if (/\s+cover$/i.test(alt)) title = alt.replace(/\s+cover$/i, '');
    });
    if (!title) title = clean(card.find('h2').first().text()) || longest;
    if (!title) title = clean(card.find('img').first().attr('alt'));
    if (cards === 1) {
      console.log('First card raw title: ' + JSON.stringify({
        alt: clean(card.find('img').first().attr('alt')),
        h2: clean(card.find('h2').first().text()),
        link: longest,
        chosen: title,
      }));
    }
    title = stripBadges(title);
    add(series, title, cardImage(card));
  });

  // Fallback for a layout without <article> cards.
  if (!cards) {
    const byId = {};
    const order = [];
    $('a[href*="/series/"]').each(function (_, anchor) {
      const series = seriesFromHref($(anchor).attr('href'));
      if (!series) return;
      if (!byId[series.id]) {
        byId[series.id] = { series: series, title: '', image: '' };
        order.push(series.id);
      }
      const entry = byId[series.id];
      const text = clean($(anchor).text());
      if (text.length > entry.title.length) entry.title = text;
      const img = $(anchor).find('img').first();
      if (!entry.image && img.length) {
        entry.image = absolute(img.attr('src'));
        const alt = clean(img.attr('alt'));
        if (/\s+cover$/i.test(alt)) entry.title = alt.replace(/\s+cover$/i, '');
        else if (!entry.title) entry.title = alt;
      }
    });
    order.forEach(function (id) {
      add(byId[id].series, stripBadges(byId[id].title), byId[id].image);
    });
    cards = order.length;
  }

  const hasButton = $('button[hx-get*="search/data"], button[hx-get*="offset"]').length > 0;
  return { results: results, cards: cards, hasButton: hasButton };
}

// ------------------------------------------------------------ series details ---

function mapStatus(text) {
  const value = clean(text).toLowerCase();
  if (value.indexOf('ongoing') === 0) return 'ONGOING';
  if (value.indexOf('complete') === 0) return 'COMPLETED';
  if (value.indexOf('hiatus') === 0) return 'HIATUS';
  if (value.indexOf('cancel') === 0) return 'CANCELLED';
  return 'ONGOING';
}

function anchorTexts($, root) {
  const out = [];
  root.find('a').each(function (_, anchor) {
    const text = clean($(anchor).text());
    if (text && out.indexOf(text) === -1) out.push(text);
  });
  return out;
}

function parseSeriesPage(html, id, slug) {
  const $ = cheerio.load(html);

  let title = clean($('section[x-data] h1').first().text()) || clean($('h1').first().text());
  if (!title) {
    title = clean($('meta[property="og:title"]').attr('content')).replace(/\s*\|\s*Weeb Central\s*$/i, '');
  }

  const info = { title: stripBadges(title), image: '', author: '', desc: '', status: 'ONGOING', tags: [] };

  let altNames = [];
  $('li').each(function (_, element) {
    const item = $(element);
    const strong = item.find('strong').first();
    if (!strong.length) return;
    const label = clean(strong.text()).replace(/:$/, '').toLowerCase();

    if (label.indexOf('author') === 0) {
      const names = anchorTexts($, item);
      info.author = names.length
        ? names.join(', ')
        : clean(item.text().replace(strong.text(), ''));
    } else if (label.indexOf('tag') === 0) {
      info.tags = anchorTexts($, item);
    } else if (label.indexOf('status') === 0) {
      const names = anchorTexts($, item);
      info.status = mapStatus(names.length ? names[0] : item.text().replace(strong.text(), ''));
    } else if (label.indexOf('description') === 0) {
      const paragraph = clean(item.find('p').first().text());
      info.desc = paragraph || clean(item.text().replace(strong.text(), ''));
    } else if (label.indexOf('associated name') === 0) {
      const names = [];
      item.find('li').each(function (__, nested) {
        const name = clean($(nested).text());
        if (name && names.indexOf(name) === -1) names.push(name);
      });
      altNames = names;
    }
  });

  if (altNames.length) {
    info.desc = (info.desc ? info.desc + '\n\n' : '') + 'Alternative titles: ' + altNames.join('; ');
  }

  const og = clean($('meta[property="og:image"]').attr('content'));
  info.image = og ? absolute(og) : coverFor(id);
  info.webURL = BASE + '/series/' + id + (slug ? '/' + slug : '');
  return info;
}

// -------------------------------------------------------------- chapter list ---

function parseChapterNumbers(name) {
  const text = String(name || '').replace(/,/g, '');
  const out = {};

  const chapter = text.match(
    /\b(?:chapter|chap|ch|episode|ep|creature|story|page|set|act|stage|round|issue|lesson|case|file|no|#)\b\s*[.\-:]?\s*(\d+(?:\.\d+)?)/i
  );
  const volume = text.match(/\b(?:volume|vol)\b\.?\s*(\d+(?:\.\d+)?)/i);

  if (volume) out.volume = parseFloat(volume[1]);
  if (chapter) {
    out.number = parseFloat(chapter[1]);
  } else if (volume) {
    out.number = parseFloat(volume[1]);
  } else {
    const any = text.match(/(\d+(?:\.\d+)?)/);
    if (any) out.number = parseFloat(any[1]);
  }
  return out;
}

function parseTime(value) {
  const raw = clean(value);
  if (!raw) return undefined;
  // "2026-12-17T00:49:36.639495Z": keep three fraction digits for strict parsers.
  const time = Date.parse(raw.replace(/(\.\d{3})\d+/, '$1'));
  return isNaN(time) ? undefined : time;
}

function parseChapterList(html) {
  const $ = cheerio.load(html);
  const chapters = [];
  const seen = {};

  $('a[href*="/chapters/"]').each(function (_, element) {
    const anchor = $(element);
    const chapterId = chapterIdFromHref(anchor.attr('href'));
    if (!chapterId || seen[chapterId]) return;
    seen[chapterId] = true;

    let name = '';
    const selectors = ['span.grow > span', 'span.flex > span'];
    for (let i = 0; i < selectors.length && !name; i += 1) {
      const text = clean(anchor.find(selectors[i]).first().text());
      if (text && !/^(last read|new)$/i.test(text)) name = text;
    }
    if (!name) {
      name = clean(anchor.text())
        .replace(/\s*Last Read.*$/i, '')
        .replace(/\s*\d{4}-\d{2}-\d{2}T.*$/, '')
        .trim();
    }
    if (!name) name = 'Chapter';

    const chapter = { chapterId: chapterId, name: name };
    const numbers = parseChapterNumbers(name);
    if (numbers.number !== undefined) chapter.number = numbers.number;
    if (numbers.volume !== undefined) chapter.volume = numbers.volume;
    const time = parseTime(anchor.find('time[datetime]').first().attr('datetime'));
    if (time !== undefined) chapter.time = time;
    chapters.push(chapter);
  });

  // The site lists newest first. Give chapters without a number (prologue,
  // oneshot, extra) a place just after the chapter that came before them.
  let last = 0;
  let run = 0;
  for (let i = chapters.length - 1; i >= 0; i -= 1) {
    const chapter = chapters[i];
    if (chapter.number !== undefined) {
      last = chapter.number;
      run = 0;
    } else {
      run += 1;
      chapter.number = Math.round((last + Math.min(run, 999) * 0.001) * 1000) / 1000;
    }
  }
  return chapters;
}

// ---------------------------------------------------------------- chapter pages ---

function parsePages(html) {
  const $ = cheerio.load(html);
  const pages = [];

  function collect(selector) {
    $(selector).each(function (_, element) {
      const img = $(element);
      const src = clean(img.attr('src') || img.attr('data-src'));
      if (!src || src.indexOf('data:') === 0) return;
      const url = absolute(src);
      if (pages.indexOf(url) === -1) pages.push(url);
    });
  }

  collect('section[x-data~="scroll"] img:not([x-show])');
  if (!pages.length) collect('img[alt*="Page"]:not([x-show])');
  if (!pages.length) collect('img[alt*="Page"]');
  if (!pages.length) {
    $('img').each(function (_, element) {
      const src = clean($(element).attr('src'));
      if (src && src.indexOf('/static/') === -1 && src.indexOf('data:') !== 0) {
        const url = absolute(src);
        if (pages.indexOf(url) === -1) pages.push(url);
      }
    });
  }
  return pages;
}

// --------------------------------------------------------------------- Source ---

// First page of a text search: when nothing matches the typed title closely,
// try other spellings of it, then rank everything by how well it matches.
async function widenSearch(req, text, primary) {
  const known = {};
  const merged = [];

  function push(item, bonus) {
    const key = item.mangaId.split('/')[0];
    if (known[key]) return;
    known[key] = true;
    const base = titleScore(item.title, text);
    // An exact title always comes first.
    merged.push({ item: item, score: base >= 100 ? 1000 + bonus : base + bonus });
  }

  primary.forEach(function (item, index) {
    // The site's own order counts for something: a title can match on a name
    // that is not shown in the card.
    push(item, 25 * (1 - index / Math.max(primary.length, 1)));
  });

  const best0 = function () {
    return primary.reduce(function (top, item) { return Math.max(top, titleScore(item.title, text)); }, 0);
  };
  const best = function () {
    return merged.reduce(function (top, entry) {
      return Math.max(top, titleScore(entry.item.title, text));
    }, 0);
  };

  console.log('Search "' + text + '": ' + primary.length + ' results, best match ' + Math.round(best0()));
  if (best() < 90) {
    const variants = queryVariants(text);
    for (let i = 0; i < variants.length && best() < 90; i += 1) {
      try {
        const variantUrl = buildSearchUrl(Object.assign({}, req, { title: variants[i] }), 0);
        if (!variantUrl) continue;
        const found = parseSearchResults(await fetchText(variantUrl, BASE + '/search'));
        console.log('Widened search "' + variants[i] + '": ' + found.results.length + ' results');
        // A narrow answer is probably the title itself, even when the card shows
        // another name for it (the site also matches on alternative names).
        const narrow = found.results.length > 0 && found.results.length <= 3;
        found.results.forEach(function (item) {
          if (narrow || titleScore(item.title, text) >= 20) push(item, narrow ? 10 : 0);
        });
      } catch (error) {
        console.warn('Widened search "' + variants[i] + '" failed: ' + error.message);
      }
    }
  }

  // Stable sort, highest score first.
  return merged
    .map(function (entry, index) { return { entry: entry, index: index }; })
    .sort(function (x, y) { return y.entry.score - x.entry.score || x.index - y.index; })
    .map(function (wrapped) { return wrapped.entry.item; });
}

class Source {
  getSourceFeeds() {
    return [
      { id: 'popular', name: 'Popular' },
      { id: 'latest', name: 'Latest updates' },
      { id: 'new', name: 'Recently added' },
    ];
  }

  getSortOptions() {
    return Object.keys(SORTS).map(function (id) {
      return { id: id, label: SORTS[id][2] };
    });
  }

  getSearchTags() {
    function section(id, label, values) {
      return {
        id: id,
        label: label,
        tags: values.map(function (value) {
          return { id: id + ':' + value, label: value };
        }),
      };
    }
    return [
      section('genre', 'Genres', GENRES),
      section('type', 'Type', TYPES),
      section('status', 'Status', STATUSES),
    ];
  }

  async getSearchResults(request, metadata) {
    const text = readQuery(request);
    const req = Object.assign({}, request || {}, { title: text });
    const offset = (metadata && Number(metadata.offset)) || 0;
    console.log('getSearchResults request: ' + JSON.stringify(request) + ' metadata: ' + JSON.stringify(metadata));

    const url = buildSearchUrl(req, offset);
    if (!url) return { results: [], metadata: undefined };

    const parsed = parseSearchResults(await fetchText(url, BASE + '/search'));
    let results = parsed.results;
    let active = req;

    // Filters or a feed sent along with the words can hide a title that exists.
    const hasFilters =
      (req.includedTags && req.includedTags.length) || (req.excludedTags && req.excludedTags.length);
    if (offset === 0 && text && !results.length && hasFilters) {
      console.log('No results with filters, searching "' + text + '" without them');
      active = { title: text };
      results = parseSearchResults(await fetchText(buildSearchUrl(active, 0), BASE + '/search')).results;
    }
    if (offset === 0 && text) results = await widenSearch(active, text, results);

    const more = parsed.cards > 0 && (parsed.cards >= PAGE_SIZE || parsed.hasButton);
    return {
      results: results,
      metadata: more ? { offset: offset + parsed.cards } : undefined,
    };
  }

  async getMangaDetails(mangaId) {
    const series = splitMangaId(mangaId);
    let html;
    try {
      html = await fetchText(BASE + '/series/' + series.id + (series.slug ? '/' + series.slug : ''));
    } catch (error) {
      if (!series.slug || error.status !== 404) throw error;
      html = await fetchText(BASE + '/series/' + series.id);
    }
    const info = parseSeriesPage(html, series.id, series.slug);
    if (!info.title) throw new Error('Could not read the series page for ' + mangaId);
    return { mangaInfo: info };
  }

  async getChapters(mangaId) {
    const series = splitMangaId(mangaId);
    const referer = BASE + '/series/' + series.id + (series.slug ? '/' + series.slug : '');

    let chapters = parseChapterList(
      await fetchText(BASE + '/series/' + series.id + '/full-chapter-list', referer)
    );
    if (!chapters.length) {
      // Last resort: the series page shows the most recent chapters.
      chapters = parseChapterList(await fetchText(referer));
    }
    return chapters;
  }

  async getChapterDetails(mangaId, chapterId) {
    const id = String(chapterId || '');
    if (!new RegExp('^' + ULID + '$').test(id)) {
      throw new Error('Not a Weeb Central chapter id: ' + chapterId);
    }
    const url =
      BASE + '/chapters/' + id + '/images?is_prev=False&current_page=1&reading_style=long_strip';
    const html = await fetchText(url, BASE + '/chapters/' + id);
    const pages = parsePages(html);
    if (!pages.length) throw new Error('Weeb Central returned no pages for chapter ' + id);
    return { pages: pages };
  }
}

module.exports = { Source };
