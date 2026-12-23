// English pages whose bytes must not change (test/fixtures/english-golden.json was rendered by
// v1.27.0, before pages had a language). Shared so the golden and the test build the same inputs.
import { fixtureConfig, fixtureDraft } from '../src/fixture.mjs';

export function englishCases() {
  const draft = () => { const d = fixtureDraft(); delete d.language; return d; };
  const full = {
    ...fixtureConfig(), language: 'en',
    author: { name: 'Ana Ruiz', url: 'https://example.com/ana' },
    template: { header_html: '<header><a href="/">Example Planner</a></header>', footer_html: '<footer>Example Planner</footer>', section_name: 'Guides', stylesheets: ['/site.css'] },
  };
  const related = [{ route: '/weekly-review/', anchor: 'How to run a weekly review' }];
  const noHeading = () => { const d = draft(); delete d.facts_heading; return d; };
  return {
    plain: [fixtureConfig(), { slug: 'plan-my-week', draft: draft(), published: '2026-12-22' }],
    full: [full, { slug: 'plan-my-week', draft: draft(), related, published: '2026-01-05', modified: '2026-03-31' }],
    sources: [{ ...fixtureConfig(), output: { dir: 'questions', format: 'html-file', url_prefix: '/questions/' } }, { slug: 'plan-my-week', draft: noHeading(), published: '2026-12-22' }],
    // a draft that says it is English on an English site
    says_en: [fixtureConfig(), { slug: 'plan-my-week', draft: { ...draft(), language: 'en' }, published: '2026-12-22' }],
  };
}
export const HAND_PAGE = '<!DOCTYPE html><html lang="en"><head><title>x</title></head><body><main><article><h1>x</h1></article></main></body></html>';
export const LINK = { route: '/questions/plan-my-week/', anchor: 'How do I plan my week?' };
