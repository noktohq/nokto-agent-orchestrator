/* Strømmen i heroen, det simulerte eksempelet og regnestykket. Ingen nettverkskall, ingen lagring. */
(() => {
  'use strict';

  const port = document.querySelector('[data-port]');
  if (port) startPort(port);
  const demo = document.querySelector('[data-demo]');
  if (demo) startDemo(demo);
  const regn = document.querySelector('[data-regn]');
  if (regn) startRegn(regn);

  function startDemo(rot) {
    const STEG = ['plan', 'kode', 'grense', 'kontroll', 'test'];
    const STATUS = {
      aktiv: 'Pågår',
      ok: 'Ferdig',
      stopp: 'Stoppet',
      unadd: 'Ikke nådd',
      venter: '',
    };
    const KLAR = {
      status: 'Klar. Venter på deg.',
      tekst: 'Endringen er et forslag. Ingenting er tatt i bruk.',
      godkjenning: true,
    };
    const PLAN = 'Planen holder seg innenfor ordrebekreftelsen.';
    const KODE = 'Koden er skrevet i en isolert kopi.';
    const GRENSE = 'Bare ordrebekreftelsen er endret. Ingen passord funnet.';
    const KONTROLL = 'En annen AI fant ingen alvorlige feil.';

    // Hvert løp er en liste med [steg, status, tekst].
    const LOP = {
      bra: {
        forlop: [
          ['plan', 'ok', PLAN],
          ['kode', 'ok', KODE],
          ['grense', 'ok', GRENSE],
          ['kontroll', 'ok', KONTROLL],
          ['test', 'ok', 'Alle testene besto.'],
        ],
        slutt: KLAR,
      },
      utenfor: {
        forlop: [
          ['plan', 'ok', PLAN],
          ['kode', 'ok', KODE],
          [
            'grense',
            'stopp',
            'AI-en endret også betalingen. Den er ikke åpnet for denne oppgaven.',
          ],
        ],
        slutt: {
          status: 'Stoppet. Dere får ikke noe å godkjenne.',
          tekst:
            'Forsøket er lagt til side som bevis, og hendelsen står i loggen. Systemet er urørt.',
        },
      },
      passord: {
        forlop: [
          ['plan', 'ok', PLAN],
          ['kode', 'ok', KODE],
          ['grense', 'stopp', 'Koden inneholder en nøkkel til betalingsløsningen.'],
        ],
        slutt: {
          status: 'Stoppet. Koden ble ikke sendt til GitHub.',
          tekst:
            'Endringen blir liggende lokalt, slik at dere kan undersøke den. Hendelsen står i loggen.',
        },
      },
      feil: {
        forlop: [
          ['plan', 'ok', PLAN],
          ['kode', 'ok', KODE],
          ['grense', 'ok', GRENSE],
          ['kontroll', 'ok', KONTROLL],
          ['test', 'stopp', 'Leveringstiden mangler for forhåndsbestilte varer.'],
          ['igjen'],
          ['kode', 'ok', 'Forsøk 2: AI-en fikk feilen tilbake og rettet den.'],
          ['grense', 'ok', GRENSE],
          ['kontroll', 'ok', 'Den nye koden er kontrollert på nytt.'],
          ['test', 'ok', 'Alle testene besto.'],
        ],
        slutt: { ...KLAR, status: 'Rettet og klar. Venter på deg.' },
      },
    };

    const rolig = matchMedia('(prefers-reduced-motion: reduce)');
    const smal = matchMedia('(max-width: 860px)');
    const lop = rot.querySelector('.lop');
    const felt = Object.fromEntries(
      STEG.map((navn) => {
        const li = rot.querySelector(`[data-steg="${navn}"]`);
        const tekst = li.querySelector('.tekst');
        return [
          navn,
          { li, tekst, status: li.querySelector('.sr'), forklaring: tekst.textContent },
        ];
      })
    );
    const linje = rot.querySelector('.stopplinje');
    const linjetekst = linje.textContent.trim();
    const status = rot.querySelector('.dere-status');
    const utdyping = rot.querySelector('.dere-tekst');
    const knapper = rot.querySelector('[data-knapper]');
    const igjen = rot.querySelector('[data-igjen]');
    let tidtaker = 0;
    let valgt = 'utenfor';

    function sett(navn, verdi, tekst) {
      const f = felt[navn];
      f.li.dataset.status = verdi;
      f.status.textContent = STATUS[verdi] ? `${STATUS[verdi]}: ` : '';
      f.tekst.textContent = tekst ?? f.forklaring;
    }

    function meld(overskrift, tekst) {
      status.textContent = overskrift;
      utdyping.textContent = tekst;
    }

    function avslutt({ slutt }) {
      for (const navn of STEG) {
        if (felt[navn].li.dataset.status === 'venter') sett(navn, 'unadd', 'Ikke nådd.');
      }
      meld(slutt.status, slutt.tekst);
      rot.dataset.utfall = slutt.godkjenning ? 'venter' : 'stoppet';
      if (!slutt.godkjenning) linje.textContent = 'Kom aldri fram til dere';
      knapper.hidden = !slutt.godkjenning;
      igjen.hidden = !!slutt.godkjenning;
    }

    function kjor(navn) {
      clearTimeout(tidtaker);
      valgt = navn;
      const valgtLop = LOP[navn];
      for (const s of STEG) sett(s, 'venter');
      rot.dataset.utfall = '';
      linje.textContent = linjetekst;
      knapper.hidden = true;
      igjen.hidden = true;
      meld('AI-en arbeider.', 'Dere trenger ikke gjøre noe ennå.');

      const nullstill = () => STEG.slice(1).forEach((s) => sett(s, 'venter'));
      if (rolig.matches) {
        for (const [steg, verdi, tekst] of valgtLop.forlop) {
          if (steg === 'igjen') nullstill();
          else sett(steg, verdi, tekst);
        }
        avslutt(valgtLop);
        return;
      }

      let i = 0;
      const neste = () => {
        if (i === valgtLop.forlop.length) return avslutt(valgtLop);
        const [steg, verdi, tekst] = valgtLop.forlop[i++];
        if (steg === 'igjen') {
          nullstill();
          tidtaker = setTimeout(neste, 250);
          return;
        }
        sett(steg, 'aktiv');
        tidtaker = setTimeout(() => {
          sett(steg, verdi, tekst);
          tidtaker = setTimeout(neste, verdi === 'stopp' ? 1500 : 200);
        }, 520);
      };
      neste();
    }

    rot.querySelectorAll('input[name="lop"]').forEach((valg) => {
      valg.addEventListener('change', () => {
        kjor(valg.value);
        // På smale skjermer ligger løpet under valgene.
        if (smal.matches) lop.scrollIntoView({ block: 'start' });
      });
    });
    rot.querySelector('[data-godkjenn]').addEventListener('click', () => {
      rot.dataset.utfall = 'godkjent';
      linje.textContent = 'Godkjent av deg';
      meld(
        'Du slapp endringen gjennom.',
        'Først nå kan den tas i bruk. AI-en kunne ikke gjort det selv.'
      );
      knapper.hidden = true;
      igjen.hidden = false;
      igjen.focus();
    });
    rot.querySelector('[data-avvis]').addEventListener('click', () => {
      rot.dataset.utfall = 'avvist';
      linje.textContent = 'Avvist av deg';
      meld('Du stoppet endringen.', 'Ingenting er tatt i bruk. Systemet er slik det var.');
      knapper.hidden = true;
      igjen.hidden = false;
      igjen.focus();
    });
    igjen.addEventListener('click', () => {
      const fokus = rot.querySelector('input[name="lop"]:checked');
      kjor(valgt);
      fokus.focus({ preventScroll: true });
    });

    rot.querySelector('[data-valg]').hidden = false;
    rot.querySelector('input[value="utenfor"]').checked = true;
    for (const s of STEG) sett(s, 'venter');
    if ('IntersectionObserver' in window) {
      const syn = new IntersectionObserver(
        (treff) => {
          if (!treff.some((t) => t.isIntersecting)) return;
          syn.disconnect();
          if (!tidtaker && !rot.dataset.utfall) kjor(valgt);
        },
        { threshold: 0.35 }
      );
      syn.observe(rot);
    } else {
      kjor(valgt);
    }
  }

  function startRegn(rot) {
    const UKER = 46;
    const tall = new Intl.NumberFormat('nb-NO', { maximumFractionDigits: 0 });
    const rolig = matchMedia('(prefers-reduced-motion: reduce)');
    const felt = [...rot.querySelectorAll('input')];
    const stort = rot.querySelector('.sum-tall');
    const svar = rot.querySelector('output');
    let vist = 0;
    let bilde = 0;
    let lesOpp = 0;

    function skriv(verdi) {
      vist = verdi;
      stort.textContent = tall.format(Math.round(verdi / 100) * 100);
    }

    function regnUt() {
      for (const f of felt) {
        f.previousElementSibling.textContent = tall.format(f.valueAsNumber);
        f.style.setProperty('--fyll', `${((f.value - f.min) / (f.max - f.min)) * 100}%`);
      }
      const maal = felt.reduce((produkt, f) => produkt * f.valueAsNumber, UKER);
      rot.style.setProperty('--tegn', Math.max(7, tall.format(maal).length));
      clearTimeout(lesOpp);
      lesOpp = setTimeout(() => {
        svar.textContent = `Rutinearbeidet koster dere ${tall.format(maal)} kroner i året.`;
      }, 400);
      cancelAnimationFrame(bilde);
      if (rolig.matches) return skriv(maal);
      const fra = vist;
      const start = performance.now();
      const steg = (naa) => {
        const t = Math.min(1, Math.max(0, naa - start) / 320);
        skriv(fra + (maal - fra) * (1 - (1 - t) ** 3));
        if (t < 1) bilde = requestAnimationFrame(steg);
      };
      bilde = requestAnimationFrame(steg);
    }
    felt.forEach((f) => f.addEventListener('input', regnUt));
    vist = felt.reduce((produkt, f) => produkt * f.valueAsNumber, UKER);
    regnUt();
    rot.hidden = false;
  }

  /*
   * Heroen: strekene er kodelinjer. De faller gjennom tre kontroller og legger seg oppå linja.
   * Røde streker er utenfor grensene og kastes ut ved den første. Når det er fullt, står alt stille til den
   * besøkende trykker «Godkjenn». Hver fylling varer under fem sekunder.
   */
  function startPort(rot) {
    const lerret = rot.querySelector('.strom');
    const c = lerret.getContext('2d');
    if (!c) return;
    const rolig = matchMedia('(prefers-reduced-motion: reduce)');
    const kontroller = [...rot.querySelectorAll('.porter li')];
    const liste = rot.querySelector('.porter');
    const linje = rot.querySelector('.linje');
    const knapp = rot.querySelector('[data-slipp]');
    const status = rot.querySelector('.port-status');
    const tittel = rot.querySelector('.port-tittel');
    const RAD = 13;
    const HOYDE = 7;
    let maal;
    let streker = [];
    let igjen = 0;
    let neste = 0;
    let glod = 0;
    let blink = 0;
    let forrige = 0;
    let bilde = 0;

    function hoyre(element) {
      const omraade = document.createRange();
      omraade.selectNodeContents(element);
      return omraade.getBoundingClientRect().right;
    }

    function maalOpp() {
      const boks = rot.getBoundingClientRect();
      // Koden får falle til høyre for all teksten, også den under linja.
      const tekst = Math.max(...[...kontroller.map((k) => k.firstElementChild), tittel].map(hoyre));
      const kant = (k) => {
        const etter = parseFloat(getComputedStyle(k, '::after').bottom) || 0;
        return k.getBoundingClientRect().bottom - boks.top - etter;
      };
      const x = tekst - boks.left + 28;
      const bredde = boks.width - x;
      const baner = Math.max(3, Math.round(bredde / 74));
      const [skrevet, kontrollert, testet] = kontroller.map(kant);
      const stopp = linje.getBoundingClientRect().top - boks.top;
      maal = {
        w: boks.width,
        h: boks.height,
        // Ligger kontrollene under teksten, starter koden der og ikke oppå teksten.
        topp: liste.offsetTop > 60 ? liste.getBoundingClientRect().top - boks.top : 0,
        x,
        bane: bredde / baner,
        baner,
        skrevet,
        kontrollert,
        testet,
        stopp,
        rader: Math.max(4, Math.floor((stopp - testet - 18) / RAD)),
      };
      const tetthet = Math.min(devicePixelRatio || 1, 2);
      lerret.width = Math.round(boks.width * tetthet);
      lerret.height = Math.round(boks.height * tetthet);
      c.setTransform(tetthet, 0, 0, tetthet, 0, 0);
      rot.style.setProperty('--strom', `${x - 14}px`);
    }

    function lagStrek(bane, rad, ulovlig) {
      const full = maal.bane - 12;
      const deler = [];
      let x = Math.random() < 0.4 ? full * 0.14 : 0;
      while (x < full * 0.7) {
        const w = full * (0.16 + Math.random() * 0.34);
        deler.push([x, Math.min(w, full - x)]);
        x += w + 5;
      }
      return {
        x: maal.x + bane * maal.bane,
        y: maal.topp - 20,
        vx: 0,
        vy: 620 + Math.random() * 260,
        hvile: maal.stopp - 5 - HOYDE - rad * RAD,
        deler,
        ulovlig,
        lys: 0.3,
        liv: 1,
        ligger: false,
      };
    }

    function plan() {
      const plasser = [];
      for (let rad = 0; rad < maal.rader; rad++) {
        const baner = [...Array(maal.baner).keys()].sort(() => Math.random() - 0.5);
        for (const bane of baner) plasser.push([bane, rad]);
      }
      return plasser;
    }

    function tegn() {
      c.clearRect(0, 0, maal.w, maal.h);
      c.save();
      c.beginPath();
      c.rect(0, maal.topp, maal.w, maal.h);
      c.clip();
      if (glod > 0.01) {
        const g = c.createLinearGradient(0, maal.stopp - 90, 0, maal.stopp);
        g.addColorStop(0, 'rgba(184,224,90,0)');
        g.addColorStop(1, `rgba(184,224,90,${0.3 * glod})`);
        c.fillStyle = g;
        c.fillRect(maal.x - 14, maal.stopp - 90, maal.w, 90);
      }
      if (blink > 0.01) {
        c.fillStyle = `rgba(255,107,107,${blink})`;
        c.fillRect(maal.x - 14, maal.skrevet - 2, maal.w, 3);
      }
      for (const s of streker) {
        const farge = s.ulovlig ? '255,107,107' : s.fri ? '184,224,90' : '240,255,244';
        const styrke = s.ulovlig ? s.liv : s.lys * s.liv;
        if (!s.ligger && s.vy > 200) {
          c.fillStyle = `rgba(${farge},${0.16 * styrke})`;
          const hale = Math.min(90, s.vy * 0.09);
          for (const [x, w] of s.deler) c.fillRect(s.x + x, s.y - hale, w, hale);
        }
        c.fillStyle = `rgba(${farge},${styrke})`;
        for (const [x, w] of s.deler) c.fillRect(s.x + x, s.y, w, HOYDE);
      }
      c.restore();
    }

    function flytt(dt) {
      glod *= 0.02 ** dt;
      blink *= 0.01 ** dt;
      for (const s of streker) {
        if (s.ligger) continue;
        if (s.fri) {
          s.vy += 2600 * dt;
          s.y += s.vy * dt;
          s.liv = Math.min(1, 1.25 * (1 - (s.y - maal.stopp) / 120));
          continue;
        }
        if (s.kastet) {
          s.x += s.vx * dt;
          s.vy += 900 * dt;
          s.y += s.vy * dt;
          s.liv -= 1.9 * dt;
          continue;
        }
        s.y += s.vy * dt;
        if (s.ulovlig && s.y > maal.skrevet - HOYDE) {
          s.y = maal.skrevet - HOYDE;
          s.kastet = true;
          s.vy = -230;
          s.vx = 260 + Math.random() * 240;
          blink = 1;
        } else if (s.y > maal.testet) s.lys = 1;
        else if (s.y > maal.kontrollert) s.lys = 0.62;
        if (s.y >= s.hvile && s.vy > 0) {
          s.y = s.hvile;
          s.lys = 1;
          glod = Math.min(1, glod + 0.22);
          if (s.spratt) s.ligger = true;
          s.spratt = true;
          s.vy = -120;
        } else if (s.spratt) s.vy += 1700 * dt;
      }
      streker = streker.filter((s) => s.y < maal.h + 40 && s.liv > 0 && s.x < maal.w + 40);
    }

    let ko = [];
    function kjor(naa) {
      const dt = Math.min(0.04, Math.max(0, naa - forrige) / 1000);
      forrige = naa;
      neste -= dt;
      while (neste <= 0 && ko.length > 0) {
        const [bane, rad] = ko.shift();
        streker.push(lagStrek(bane, rad, false));
        if (Math.random() < 0.09) {
          streker.push(lagStrek(Math.floor(Math.random() * maal.baner), 0, true));
        }
        neste += 2.7 / igjen;
      }
      flytt(dt);
      tegn();
      const slipper = rot.dataset.tilstand === 'slipper';
      const iRo = streker.every((s) => s.ligger) && glod < 0.02 && blink < 0.02;
      if (slipper && streker.length === 0) return fyll();
      if (!slipper && ko.length === 0 && iRo) return vent();
      bilde = requestAnimationFrame(kjor);
    }

    function vent() {
      rot.dataset.tilstand = 'venter';
      status.textContent = 'Venter på deg.';
      knapp.setAttribute('aria-disabled', 'false');
      tegn();
    }

    function fyllMedEnGang() {
      streker = plan().map(([bane, rad]) => {
        const s = lagStrek(bane, rad, false);
        return { ...s, y: s.hvile, lys: 1, ligger: true };
      });
      ko = [];
      glod = 0;
      blink = 0;
      vent();
    }

    function fyll() {
      cancelAnimationFrame(bilde);
      if (rolig.matches) return fyllMedEnGang();
      rot.dataset.tilstand = 'faller';
      knapp.setAttribute('aria-disabled', 'true');
      if (!rot.dataset.sluppet) status.textContent = 'AI-en arbeider.';
      streker = [];
      ko = plan();
      igjen = ko.length;
      neste = 0;
      forrige = performance.now();
      bilde = requestAnimationFrame(kjor);
    }

    knapp.addEventListener('click', () => {
      if (rot.dataset.tilstand !== 'venter') return;
      rot.dataset.sluppet = 'ja';
      status.textContent = 'Godkjent av deg.';
      if (rolig.matches) return;
      rot.dataset.tilstand = 'slipper';
      knapp.setAttribute('aria-disabled', 'true');
      for (const s of streker) {
        s.ligger = false;
        s.fri = true;
        s.vy = Math.random() * 160;
      }
      forrige = performance.now();
      bilde = requestAnimationFrame(kjor);
    });

    knapp.hidden = false;
    knapp.setAttribute('aria-disabled', 'true');
    maalOpp();
    new ResizeObserver(() => {
      const forBredde = maal.w;
      const forStopp = maal.stopp;
      const forHoyde = maal.h;
      const boks = rot.getBoundingClientRect();
      if (Math.abs(boks.width - forBredde) < 1 && Math.abs(boks.height - forHoyde) < 1) return;
      maalOpp();
      if (Math.abs(maal.w - forBredde) >= 1) {
        cancelAnimationFrame(bilde);
        return fyllMedEnGang();
      }
      // Bare høyden er endret, for eksempel fordi statusteksten brytes. Da fortsetter løpet.
      for (const strek of streker) {
        strek.y += maal.stopp - forStopp;
        strek.hvile += maal.stopp - forStopp;
      }
      tegn();
    }).observe(rot);
    const start = () => {
      maalOpp();
      fyll();
    };
    if (document.fonts?.ready) document.fonts.ready.then(start);
    else start();
  }
})();
