// Rehberli tur: demoda ilk açılışta kendiliğinden başlar, sayfalar arasında gezdirir, kapatılınca yeniden açılmaz.
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadClient } = require('./helpers/client');

const COMPANY = { name: 'Acme Yazılım', legal_name: 'Acme Yazılım A.Ş.', offering: 'Stok yönetimi yazılımı', sender_name: 'Çağrı Öztürk', sender_title: 'Satış Müdürü', address: 'Örnek Mah. 1, İstanbul' };

describe('rehberli tur', () => {
  let ui, app, steps;
  beforeEach(() => { ui = loadClient(); ui.store.saveCompany(COMPANY); app = ui.app; app.init(); steps = ui.get('TOUR_STEPS'); });
  const text = (id) => ui.element(id).textContent;

  it('her adımın sayfası, hedefi, başlığı ve metni vardır; sayfalar menüde gerçekten bulunur', () => {
    const pages = ['company', 'dashboard', 'icp', 'pipeline', 'emails', 'responses', 'campaigns', 'agent', 'assistant', 'prospects', 'history', 'reports'];
    assert.ok(steps.length >= 6);
    for (const s of steps) {
      assert.ok(pages.includes(s.page), s.page);
      assert.ok(s.target && s.title && s.text.length > 40, s.title);
    }
  });

  it('başlayınca ilk adımı gösterir; ileri ve geri adım sayfasını açar', () => {
    app.startTour();
    assert.equal(app.currentPage, steps[0].page);
    assert.equal(text('tour-title'), steps[0].title);
    assert.equal(text('tour-count'), `1 / ${steps.length}`);
    assert.equal(ui.element('tour-prev').disabled, true);
    const i = steps.findIndex((s) => s.page !== steps[0].page);
    for (let k = 0; k < i; k++) app.tourNext();
    assert.equal(app.currentPage, steps[i].page);
    assert.equal(text('tour-text'), steps[i].text);
    assert.equal(ui.element('tour-prev').disabled, false);
    app.tourPrev();
    assert.equal(text('tour-title'), steps[i - 1].title);
  });

  it('son adımda düğme "Bitir" olur ve tur kapanır', () => {
    app.startTour();
    for (let k = 1; k < steps.length; k++) app.tourNext();
    assert.equal(text('tour-next'), 'Bitir');
    assert.equal(app.tourActive(), true);
    app.tourNext();
    assert.equal(app.tourActive(), false);
    assert.equal(ui.storage.tour_seen, '1');
  });

  it('yalnızca demoda ve yalnızca ilk açılışta kendiliğinden başlar', () => {
    assert.equal(app.maybeStartTour(), false, 'demo değilken başlamaz');
    assert.equal(app.tourActive(), false);
    ui.store.demo = true;
    assert.equal(app.maybeStartTour(), true);
    assert.equal(app.tourActive(), true);
    app.endTour();
    assert.equal(app.maybeStartTour(), false, 'bir kez görüldükten sonra yeniden açılmaz');
    app.startTour();
    assert.equal(app.tourActive(), true, 'kullanıcı düğmeyle yeniden başlatabilir');
  });
});
