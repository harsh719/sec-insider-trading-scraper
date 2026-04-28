// SEC insider-trading scraper.
//
// Pulls Form 4 (insider transactions) and Form 144 (notice of intent to
// sell restricted stock) from SEC EDGAR. Both are direct insider-liquidity
// signals — officers, directors, and 10%+ owners of public companies.
//
// Optional MailsFinder enrichment looks up the insider's verified email
// using the issuer company's domain.
//
// Usage:
//   node scrape.js [--form=4] [--days=7] [--max=200] [--config=config.json]
//   node scrape.js --form=144 [--days=30]
//
// All EDGAR data is free, public, no auth. MailsFinder is optional
// (set MAILSFINDER_API_KEY env var to enable).

import fs from 'node:fs';
import path from 'node:path';

// SEC requires a User-Agent of the form "Name email@host" — without an email,
// requests are rejected 403. Set EDGAR_USER_AGENT env var to override.
const UA = process.env.EDGAR_USER_AGENT
    || 'Insider Signals Scraper signals-scraper@example.com';
const EDGAR_SEARCH = 'https://efts.sec.gov/LATEST/search-index';
const EDGAR_TICKERS = 'https://www.sec.gov/files/company_tickers.json';

// ============================================================================
// Argument parsing
// ============================================================================

function parseArgs(argv) {
    const args = { form: '4', days: 7, max: 200, config: null };
    for (const a of argv.slice(2)) {
        const [k, v] = a.startsWith('--') ? a.slice(2).split('=') : [];
        if (!k) continue;
        if (k === 'form') args.form = String(v);
        else if (k === 'days') args.days = parseInt(v, 10) || 7;
        else if (k === 'max') args.max = parseInt(v, 10) || 200;
        else if (k === 'config') args.config = String(v);
    }
    return args;
}

// Map our short --form values to the actual EDGAR form codes.
// This scraper only supports insider-liquidity forms: 4 and 144.
const FORM_CODES = {
    '4': '4',
    'form4': '4',
    '144': '144',
    'form144': '144',
};

// ============================================================================
// EDGAR fetch + search
// ============================================================================

async function edgarFetch(url, expectJson = true) {
    const res = await fetch(url, {
        headers: {
            'User-Agent': UA,
            'Accept': expectJson ? 'application/json' : 'text/html,application/xhtml+xml',
        },
    });
    if (!res.ok) throw new Error(`EDGAR ${res.status} ${url}`);
    return expectJson ? res.json() : res.text();
}

function isoDateNDaysAgo(n) {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().slice(0, 10);
}

async function searchFilings(formCode, days, maxHits) {
    const startdt = isoDateNDaysAgo(days);
    const enddt = isoDateNDaysAgo(0);
    const out = [];
    let from = 0;
    const HITS_PER_PAGE = 100;
    while (out.length < maxHits) {
        const url = `${EDGAR_SEARCH}?forms=${encodeURIComponent(formCode)}&dateRange=custom&startdt=${startdt}&enddt=${enddt}&hits=${HITS_PER_PAGE}&from=${from}`;
        let data;
        try {
            data = await edgarFetch(url);
        } catch (e) {
            console.error(`Search page from=${from} failed: ${e}`);
            break;
        }
        const hits = data?.hits?.hits || [];
        if (hits.length === 0) break;
        for (const h of hits) {
            out.push(h);
            if (out.length >= maxHits) break;
        }
        if (hits.length < HITS_PER_PAGE) break;
        from += HITS_PER_PAGE;
        await sleep(120); // be polite — EDGAR rate-limit is ~10 req/s
    }
    return out;
}

// ============================================================================
// Hit parser — splits the two sides of a filing depending on form type.
// ============================================================================

// EDGAR's display_names looks like "NAME (TICKER) (CIK 0000123456)" or
// "NAME (CIK 0000123456)" depending on whether the entity has a ticker.
function parseDisplayName(s) {
    if (!s) return { name: null, ticker: null, cik: null };
    const m = s.match(/^(.+?)\s*(?:\(([A-Z][A-Z0-9.\-]{0,7})\)\s*)?\(CIK\s*(\d+)\)\s*$/i);
    if (!m) return { name: s, ticker: null, cik: null };
    return {
        name: m[1].trim(),
        ticker: m[2] ? m[2].toUpperCase() : null,
        cik: m[3].replace(/^0+/, '') || m[3],
    };
}

// Order of names depends on form type:
//   Form 4   — [insider, issuer]
//   Form 144 — [issuer, insider]
function parseHit(hit, form) {
    const src = hit._source || {};
    const accession = (hit._id || '').split(':')[0];
    const filed = src.file_date || src.filed_at || '';
    const names = (src.display_names || []).map(parseDisplayName);
    let issuer = null, insider = null;
    if (form === '4') {
        insider = names[0] || null;
        issuer = names[1] || null;
    } else if (form === '144') {
        issuer = names[0] || null;
        insider = names[1] || null;
    } else {
        issuer = names[0] || null;
        insider = names[1] || null;
    }
    return {
        form,
        accession,
        filed_at: filed,
        issuer_name: issuer?.name ?? null,
        issuer_ticker: issuer?.ticker ?? null,
        issuer_cik: issuer?.cik ?? null,
        insider_name: insider?.name ?? null,
        insider_cik: insider?.cik ?? null,
        primary_doc_url: accession && (issuer?.cik || insider?.cik)
            ? `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${issuer?.cik || insider?.cik}&type=${encodeURIComponent(form)}&dateb=&owner=include&count=10`
            : '',
    };
}

// ============================================================================
// Issuer-domain resolution — the EDGAR company-tickers JSON has every public
// issuer's name + ticker but NO website. We resolve domains via SearXNG when
// MailsFinder enrichment is requested.
// ============================================================================

async function resolveIssuerDomain(name, ticker) {
    // SearXNG — same hardcoded Contabo instance used by the b2b-intent-signals
    // sister project. Public, no auth.
    const SEARXNG = 'http://95.111.239.85:8888/search';
    const NON_COMPANY = ['sec.gov', 'wikipedia.org', 'linkedin.com', 'crunchbase.com', 'bloomberg.com',
        'reuters.com', 'cnbc.com', 'forbes.com', 'finance.yahoo.com', 'marketwatch.com',
        'fool.com', 'seekingalpha.com', 'investing.com', 'nasdaq.com', 'nyse.com',
        'youtube.com', 'twitter.com', 'x.com', 'facebook.com'];
    const queries = [
        ticker ? `"${ticker}" "${name}" investor relations site` : null,
        `"${name}" investor relations`,
    ].filter(Boolean);

    for (const q of queries) {
        const url = `${SEARXNG}?q=${encodeURIComponent(q)}&format=json`;
        try {
            const res = await fetch(url, { headers: { 'User-Agent': UA } });
            if (!res.ok) continue;
            const data = await res.json();
            for (const r of (data.results || []).slice(0, 8)) {
                let host;
                try { host = new URL(r.url).hostname.replace(/^www\./, '').toLowerCase(); }
                catch { continue; }
                if (NON_COMPANY.some((d) => host === d || host.endsWith('.' + d))) continue;
                if (!host.includes('.')) continue;
                // Drop multi-segment subdomains for cleaner email-domain match
                return host.replace(/^(ir|investors|investor|press|news|about)\./, '');
            }
        } catch { /* fall through */ }
    }
    return null;
}

// ============================================================================
// MailsFinder
// ============================================================================

async function findEmail(firstName, lastName, domain, apiKey) {
    if (!apiKey) return { email: null, status: 'not_enriched' };
    if (!domain) return { email: null, status: 'no_domain' };
    try {
        const res = await fetch('https://server.mailsfinder.com/api/access-key/email/findEmail', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ first_name: firstName, last_name: lastName, domain }),
        });
        if (res.status === 401 || res.status === 403) return { email: null, status: 'error' };
        if (!res.ok) return { email: null, status: 'not_found' };
        const body = await res.json();
        const email = pickEmailFrom(body);
        return email ? { email, status: 'verified' } : { email: null, status: 'not_found' };
    } catch {
        return { email: null, status: 'error' };
    }
}

function pickEmailFrom(body) {
    if (!body || typeof body !== 'object') return null;
    for (const v of [body.email, body.data?.email, body.result?.email, body.response?.email]) {
        if (typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) return v.trim();
    }
    return null;
}

// EDGAR insiders are written as "LAST FIRST" sometimes ("Smith John A"),
// sometimes "First Last" — try both orderings before giving up.
function splitInsiderName(full) {
    if (!full) return null;
    const parts = full.trim().replace(/,$/, '').split(/\s+/).filter(Boolean);
    if (parts.length < 2) return null;
    // EDGAR convention is usually LAST FIRST [MIDDLE], so the first token is the surname.
    return [
        { firstName: parts[1], lastName: parts[0] },
        { firstName: parts[0], lastName: parts[parts.length - 1] },
    ];
}

// ============================================================================
// CSV writer
// ============================================================================

function writeCsv(filePath, rows) {
    if (rows.length === 0) { fs.writeFileSync(filePath, ''); return; }
    const cols = Object.keys(rows[0]);
    const esc = (v) => {
        if (v == null) return '';
        const s = String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    fs.writeFileSync(filePath, [cols.join(','), ...rows.map(r => cols.map(c => esc(r[c])).join(','))].join('\n') + '\n');
}

// ============================================================================
// Concurrency
// ============================================================================

async function runWithConcurrency(items, concurrency, fn) {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
        while (true) {
            const idx = i++;
            if (idx >= items.length) return;
            try { out[idx] = await fn(items[idx], idx); }
            catch (e) { out[idx] = { error: String(e) }; }
        }
    }));
    return out;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ============================================================================
// Main
// ============================================================================

async function main() {
    const args = parseArgs(process.argv);
    const formCode = FORM_CODES[args.form.toLowerCase()];
    if (!formCode) {
        console.error(`Unknown --form=${args.form}. Supported: 4, 144, sc_to_t (or sctot)`);
        process.exit(1);
    }

    let cfg = {
        enableEmailEnrichment: false,
        mailsfinderApiKey: '',
        domainResolveConcurrency: 6,
        emailLookupConcurrency: 6,
        outputCsv: `signals_${args.form}.csv`,
        outputJson: `signals_${args.form}.json`,
    };
    if (args.config && fs.existsSync(args.config)) {
        try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(args.config, 'utf-8')) }; }
        catch (e) { console.error(`Config parse error: ${e}`); }
    }
    if (!cfg.mailsfinderApiKey && process.env.MAILSFINDER_API_KEY) {
        cfg.mailsfinderApiKey = process.env.MAILSFINDER_API_KEY;
        cfg.enableEmailEnrichment = true;
    }

    console.log(`Searching EDGAR for form ${formCode}, last ${args.days} days, max ${args.max} hits...`);
    const hits = await searchFilings(formCode, args.days, args.max);
    console.log(`Got ${hits.length} filings.`);

    const records = hits.map((h) => parseHit(h, formCode)).filter((r) => r.issuer_name && r.insider_name);
    console.log(`Parsed: ${records.length} (issuer + party both present).`);

    if (cfg.enableEmailEnrichment && cfg.mailsfinderApiKey) {
        // Resolve issuer domain (one SERP query per UNIQUE issuer — many filings
        // share the same issuer, so de-dupe to avoid wasted queries).
        const uniqIssuers = [...new Set(records.map((r) => `${r.issuer_name}||${r.issuer_ticker || ''}`))];
        console.log(`Resolving domain for ${uniqIssuers.length} unique issuers...`);
        const domainMap = new Map();
        await runWithConcurrency(uniqIssuers, cfg.domainResolveConcurrency, async (key) => {
            const [name, ticker] = key.split('||');
            const d = await resolveIssuerDomain(name, ticker || null);
            domainMap.set(key, d);
        });

        // Run MailsFinder for each filing's party (the insider/offeror).
        console.log(`Looking up emails for ${records.length} filings (concurrency=${cfg.emailLookupConcurrency})...`);
        await runWithConcurrency(records, cfg.emailLookupConcurrency, async (rec) => {
            const issuerKey = `${rec.issuer_name}||${rec.issuer_ticker || ''}`;
            const domain = domainMap.get(issuerKey) || null;
            rec.issuer_domain = domain;
            const candidates = splitInsiderName(rec.insider_name) || [];
            for (const c of candidates) {
                const r = await findEmail(c.firstName, c.lastName, domain, cfg.mailsfinderApiKey);
                if (r.status === 'verified') {
                    rec.first_name = c.firstName;
                    rec.last_name = c.lastName;
                    rec.email = r.email;
                    rec.email_status = 'verified';
                    return;
                }
                if (r.status === 'error') {
                    rec.email_status = 'error';
                    return;
                }
                rec.email_status = r.status;
            }
        });
    } else {
        records.forEach((r) => {
            r.issuer_domain = null;
            r.email = null;
            r.email_status = 'not_enriched';
        });
    }

    // Build final shape
    const out = records.map((r) => ({
        form: r.form,
        accession: r.accession,
        filed_at: r.filed_at,
        issuer_name: r.issuer_name,
        issuer_ticker: r.issuer_ticker || '',
        issuer_cik: r.issuer_cik || '',
        issuer_domain: r.issuer_domain || '',
        insider_name: r.insider_name,
        insider_cik: r.insider_cik || '',
        first_name: r.first_name || '',
        last_name: r.last_name || '',
        email: r.email || '',
        email_status: r.email_status || 'not_enriched',
        primary_doc_url: r.primary_doc_url || '',
    }));

    writeCsv(cfg.outputCsv, out);
    fs.writeFileSync(cfg.outputJson, JSON.stringify(out, null, 2));

    const verified = out.filter((r) => r.email_status === 'verified').length;
    console.log('\nDone.');
    console.log(`  Total filings: ${out.length}`);
    console.log(`  With verified email: ${verified}`);
    console.log(`  CSV: ${path.resolve(cfg.outputCsv)}`);
    console.log(`  JSON: ${path.resolve(cfg.outputJson)}`);
}

main().catch((e) => { console.error('Fatal:', e); process.exit(1); });
