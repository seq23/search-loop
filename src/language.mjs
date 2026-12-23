// A page's language comes from its own record (draft.language), never from a word list, and it
// sets every word the engine or the site's template adds around the writer's text (v1.28.0: a
// Spanish page on peacebestillapp.com had an English button, headings, dates and footer).
// A record with no language is in the site's language (config `language`, default en), so pages
// written before v1.28.0 render byte for byte as they did. There is no English fallback: a language
// the engine or the site has no words for stops with the name of each missing one.
import { NamedStop, EXIT } from './util.mjs';

export const STRINGS = {
  en: {
    faq: 'Frequently asked questions', related: 'Related questions', sources: 'Sources', section: 'Questions',
    breadcrumb: 'Breadcrumb', published: 'Published', updated: 'Updated', by: 'By',
    months: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
    date: (day, month, year) => `${day} ${month} ${year}`,
  },
  es: {
    faq: 'Preguntas frecuentes', related: 'Preguntas relacionadas', sources: 'Fuentes', section: 'Preguntas',
    breadcrumb: 'Ruta de navegación', published: 'Publicado el', updated: 'Actualizado el', by: 'Por',
    months: ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'],
    date: (day, month, year) => `${day} de ${month} de ${year}`,
  },
};

// The language code a value means: "es-MX" and "spa" are es, "eng" is en. '' when the value is not
// a code ("Spanish").
export const primaryLang = (x) => {
  const m = String(x ?? '').trim().match(/^([A-Za-z]{2,3})(?:[-_][A-Za-z0-9]{2,8})*$/);
  return m ? Intl.getCanonicalLocales(m[1])[0].split('-')[0] : '';
};
// What a record states: its code, else the words it wrote, so that an unreadable value stops by
// name. Only an absent value means the site's language.
const stated = (x) => primaryLang(x) || String(x ?? '').trim();
export const siteLang = (cfg) => primaryLang(cfg.language) || 'en';
export const pageLang = (cfg, record) => stated(record?.language) || siteLang(cfg);
export const htmlLang = (html) => primaryLang((String(html).match(/<html\b[^>]*?\slang=["']?([A-Za-z0-9_-]+)/i) || [])[1]);

// What a page in `lang` still needs before it can be written, by name. The site's own words
// (button, home and section addresses, header, footer) live in config `languages.<code>`.
export function missingStrings(cfg, lang) {
  const code = stated(lang) || siteLang(cfg);
  const engine = Object.hasOwn(STRINGS, code) ? [] : Object.keys(STRINGS.en).map((k) => `engine.${code}.${k}`);
  if (code === siteLang(cfg)) return engine;
  const own = cfg.languages?.[code];
  const t = cfg.template || {};
  const need = ['action.label', 'action.url', 'home_url', 'section_url', ...(t.header_html ? ['header_html'] : []), ...(t.footer_html ? ['footer_html'] : [])];
  return [...engine, ...need.filter((k) => !k.split('.').reduce((x, part) => x?.[part], own)).map((k) => `languages.${code}.${k}`)];
}

// Before a live page is edited: true (and one NAMED STOP note) when its language has no words, so
// the page is left exactly as it is, never re-written in the site's language.
export function wordless(cfg, record, route, notes) {
  const lang = pageLang(cfg, record);
  if (!missingStrings(cfg, lang).length) return false;
  const line = `NAMED STOP [LANGUAGE_STRINGS_MISSING] ${missingMessage(cfg, lang)}; ${route} was left as it is`;
  if (!notes.includes(line)) notes.push(line);
  return true;
}

// The language's English name, for a rewrite prompt.
export const languageName = (lang) => new Intl.DisplayNames(['en'], { type: 'language' }).of(primaryLang(lang) || 'en');

export const missingMessage = (cfg, lang) => (stated(lang) && !primaryLang(lang)
  ? `the page's language is written "${stated(lang)}", which is not a language code (a code is "en" or "es")`
  : `no ${primaryLang(lang) || siteLang(cfg)} words for: ${missingStrings(cfg, lang).join(', ')}`);

// The config as a page in `lang` sees it, with the engine's words for that language. In the site's
// own language it is the config itself; otherwise the button, header, footer and section name are
// the ones config gives for that language, never the site language's.
export function localize(cfg, lang) {
  const code = stated(lang) || siteLang(cfg);
  if (missingStrings(cfg, code).length) throw new NamedStop('LANGUAGE_STRINGS_MISSING', missingMessage(cfg, code), EXIT.PROBLEMS);
  const words = STRINGS[code];
  if (code === siteLang(cfg)) {
    return { lang: code, words, cfg, homeHref: '/', homeUrl: `${cfg.base_url}/`, sectionUrl: cfg.base_url + cfg.output.url_prefix };
  }
  const own = cfg.languages[code];
  const abs = (u) => new URL(u, `${cfg.base_url}/`).href;
  const template = { ...(cfg.template || {}), header_html: own.header_html, footer_html: own.footer_html, section_name: own.section_name };
  return { lang: code, words, cfg: { ...cfg, action: own.action, template }, homeHref: own.home_url, homeUrl: abs(own.home_url), sectionUrl: abs(own.section_url) };
}

// The button a page in `lang` must end in, for the gate. Never throws: a live page whose language
// has no words yet is judged as before.
export const actionFor = (cfg, lang) => (primaryLang(lang) && primaryLang(lang) !== siteLang(cfg) && cfg.languages?.[primaryLang(lang)]?.action?.url ? cfg.languages[primaryLang(lang)].action : cfg.action);
