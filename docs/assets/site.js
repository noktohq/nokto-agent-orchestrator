/* Det simulerte eksempelet og regnestykket. Ingen nettverkskall, ingen lagring. */
(() => {
  'use strict';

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
    const linjetekst = linje.textContent;
    const status = rot.querySelector('.dere-status');
    const utdyping = rot.querySelector('.dere-tekst');
    const knapper = rot.querySelector('[data-knapper]');
    const igjen = rot.querySelector('[data-igjen]');
    let tidtaker = 0;
    let valgt = 'bra';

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
    rot.querySelector('input[value="bra"]').checked = true;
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
    const sum = rot.querySelector('.sum');
    const time = rot.querySelector('[data-time]');
    const tall = new Intl.NumberFormat('nb-NO', { maximumFractionDigits: 0 });
    const felt = [...rot.querySelectorAll('input')];

    function regnUt() {
      const verdier = felt.map((f) => {
        const ok = f.value !== '' && f.validity.valid;
        f.setAttribute('aria-invalid', String(!ok));
        return ok ? f.valueAsNumber : NaN;
      });
      const [antall, timer, kostnad] = verdier;
      const arlig = antall * timer * kostnad * UKER;
      sum.textContent = Number.isFinite(arlig) ? `${tall.format(arlig)} kr i året` : '–';
      time.textContent = Number.isFinite(kostnad)
        ? `Hver time i uka som flyttes fra én utvikler, utgjør ${tall.format(kostnad * UKER)} kr i året.`
        : 'Fyll inn alle tre tallene.';
    }
    felt.forEach((f) => f.addEventListener('input', regnUt));
    regnUt();
    rot.hidden = false;
  }
})();
