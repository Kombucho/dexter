"""Pre-open context snapshot for the OKX stock-perp paper book. LOG-ONLY: nothing in book.py, paper.py or gate.py
reads it. Approved by Kombucho 24 Nov 2026 ("build it as a log first and test it later"). It will be tested as a
filter later, against the strategy gates, under the plan pre-registered in CHANGELOG.md (2026-11-24 entry).

python3 context.py [YYYY-MM-DD]   -> session date (US/Eastern trading day). Default: today's date in New York.
Writes data/okx-stocks/context-<date>.json (overwrites; the x_read agent fills x_read in place) and appends one line to
data/okx-stocks/context.jsonl (append-only history of every snapshot as first written).

Sources (free, public, no key). Any failure is recorded as status "error" with the reason; the snapshot fails open
and never fills in a value it did not fetch.
  macro      ForexFactory weekly JSON via https://nfs.faireconomy.media/ff_calendar_thisweek.json (current Sun-Sat
             week, ET) and ff_calendar_nextweek.json (often 404 until it is published). USD events only.
  earnings   https://api.nasdaq.com/api/calendar/earnings?date=YYYY-MM-DD (US listings; time = pre-market /
             after-hours / not-supplied). Non-US OKX names (SAMSUNG, SKHYNIX, XIAOMI, ...) are not covered.
  market     https://api.nasdaq.com/api/market-info (today's US session status) as a cross-check of the
             holiday/half-day calendar, which is computed from NYSE rules in this file.
  universe   book.universe() (live OKX stock perps with 24h volume >= $2M); fallback: the 1d cache file names.

TAGS (defined 24 Nov 2026 before any snapshot was taken; do not tune). D = session date, ET times.
  macro_high_impact_today       a USD event with impact "High" dated D, at or before 16:00 ET
  macro_high_impact_preopen     ... of those, at or before 09:30 ET
  macro_high_impact_intraday    ... of those, after 09:30 ET and at or before 16:00 ET
  macro_high_impact_next_day    a USD "High" event on the next trading day, at or before 16:00 ET
  fomc_today                    title contains "FOMC Statement", "Federal Funds Rate" or "FOMC Press Conference" on D
  fed_speaker_today             title contains "Speaks" and ("FOMC" or "Fed Chair" or "Powell") on D
  earnings_in_universe_today    a universe name reports with its first price reaction in session D: after-hours on
                                the prior trading day, pre-market on D, or time-not-supplied on D
  earnings_in_universe_amc_today  a universe name reports after-hours on D
  earnings_megacap_today        same as earnings_in_universe_today for MEGACAPS
  earnings_megacap_amc_today    same as earnings_in_universe_amc_today for MEGACAPS
  monthly_opex                  D is the third Friday of the month (or the prior trading day if that Friday is a holiday)
  quad_witching                 monthly_opex and the month is Mar/Jun/Sep/Dec
  opex_week                     D is in the Mon-Fri week that contains the monthly opex day
  month_end                     D is the last trading day of its month
  month_start                   D is the first trading day of its month
  half_day                      NYSE early close (13:00 ET) on D
  pre_holiday                   the next weekday after D is a NYSE full holiday
  not_trading_day               D is a weekend or NYSE full holiday (snapshot still written, tags otherwise computed)
A tag is null (unknown) when its source failed, never false.

x_read (filled by a separate agent run, never by this script). Schema:
  {"status": "pending" | "ok" | "partial" | "error", "reason": str|null, "read_at": ISO, "read_by": str,
   "window": {"from": ISO, "to": ISO},
   "accounts_read": [{"handle": str, "posts_seen": int, "status": "ok" | "no_posts" | "error"}],
   "leans": [{"target": "SPX" | "NDX" | "<OKX symbol>", "lean": "bull" | "bear" | "neutral",
              "handle": str, "quote": str (<= 200 chars, verbatim), "url": "https://x.com/<handle>/status/<id>",
              "posted_at": ISO}],
   "per_target": {"<target>": {"bull": int, "bear": int, "neutral": int}},
   "overall_tone": "bull" | "bear" | "mixed" | "neutral" | null, "notes": str}
  Accounts come from scripts/okx-stocks/context_x_accounts.json. Only leans with a post URL count.
"""
import json, os, sys, time, urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.normpath(os.path.join(HERE, '../../data/okx-stocks'))
ROME, ET = ZoneInfo('Europe/Rome'), ZoneInfo('America/New_York')
UA = {'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json'}
FF_THIS = 'https://nfs.faireconomy.media/ff_calendar_thisweek.json'
FF_NEXT = 'https://nfs.faireconomy.media/ff_calendar_nextweek.json'
NQ_EARN = 'https://api.nasdaq.com/api/calendar/earnings?date={}'
NQ_MKT = 'https://api.nasdaq.com/api/market-info'
# Largest S&P 500 / Nasdaq-100 weights (index movers), fixed 24 Nov 2026.
MEGACAPS = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'GOOG', 'META', 'AVGO', 'TSLA', 'BRK.B', 'LLY', 'JPM', 'WMT',
            'V', 'MA', 'ORCL', 'NFLX', 'XOM', 'COST', 'PLTR', 'AMD']
SOURCES = []


def fetch(url, tries=3):
    t0 = datetime.now(ROME).isoformat(timespec='seconds')
    last = None
    for i in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20) as r:
                data = json.load(r)
            SOURCES.append({'url': url, 'fetched_at': t0, 'status': 'ok'})
            return data
        except Exception as e:
            last = e
            code = getattr(e, 'code', None)
            if code in (403, 404):
                break
            time.sleep(1.5 * (i + 1))
    SOURCES.append({'url': url, 'fetched_at': t0, 'status': 'error', 'reason': f'{type(last).__name__}: {last}'[:200]})
    raise RuntimeError(f'{type(last).__name__}: {last}'[:200])


# ---------- NYSE calendar (rules; cross-checked against Nasdaq market-info for today) ----------
def _easter(y):
    a, b, c = y % 19, y // 100, y % 100
    d, e = b // 4, b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    mo = (h + l - 7 * m + 114) // 31
    return date(y, mo, (h + l - 7 * m + 114) % 31 + 1)


def _nth(y, m, wd, n):
    d = date(y, m, 1)
    d += timedelta((wd - d.weekday()) % 7)
    return d + timedelta(7 * (n - 1))


def _last(y, m, wd):
    d = date(y, m + 1, 1) - timedelta(1) if m < 12 else date(y, 12, 31)
    return d - timedelta((d.weekday() - wd) % 7)


def _obs(d):
    return d - timedelta(1) if d.weekday() == 5 else d + timedelta(1) if d.weekday() == 6 else d


def nyse_holidays(y):
    h = {_nth(y, 1, 0, 3): 'Martin Luther King Jr. Day', _nth(y, 2, 0, 3): "Presidents' Day",
         _easter(y) - timedelta(2): 'Good Friday', _last(y, 5, 0): 'Memorial Day',
         _obs(date(y, 6, 19)): 'Juneteenth', _obs(date(y, 7, 4)): 'Independence Day',
         _nth(y, 9, 0, 1): 'Labor Day', _nth(y, 11, 3, 4): 'Thanksgiving', _obs(date(y, 12, 25)): 'Christmas'}
    ny = date(y, 1, 1)
    if ny.weekday() != 5:          # NYSE does not observe New Year's on the prior Friday
        h[_obs(ny)] = "New Year's Day"
    return h


def holiday(d):
    return nyse_holidays(d.year).get(d)


def half_day(d):
    if not is_trading(d):
        return None
    if d == _nth(d.year, 11, 3, 4) + timedelta(1):
        return 'day after Thanksgiving'
    if d.month == 12 and d.day == 24:
        return 'Christmas Eve'
    if d.month == 7 and d.day == 3 and holiday(date(d.year, 7, 4)):
        return 'eve of Independence Day'
    return None


def is_trading(d):
    return d.weekday() < 5 and not holiday(d)


def next_trading(d, n=1):
    out = []
    while len(out) < n:
        d += timedelta(1)
        if is_trading(d):
            out.append(d)
    return out


def prev_trading(d):
    d -= timedelta(1)
    while not is_trading(d):
        d -= timedelta(1)
    return d


def monthly_opex(y, m):
    f = _nth(y, m, 4, 3)
    return f if is_trading(f) else prev_trading(f)


# ---------- macro ----------
def ff_week_start(d):
    return d - timedelta((d.weekday() + 1) % 7)   # Sunday


def macro_for(days, now_et):
    """{iso day: {'status', 'events' | 'reason'}} for the given ET dates."""
    this_start = ff_week_start(now_et.date())
    feeds, out = {}, {}
    for d in days:
        ws = ff_week_start(d)
        url = FF_THIS if ws == this_start else FF_NEXT if ws == this_start + timedelta(7) else None
        if url is None:
            out[d.isoformat()] = {'status': 'error', 'reason': 'no free weekly feed covers this date (only this and next week)'}
            continue
        if url not in feeds:
            try:
                feeds[url] = ('ok', fetch(url))
            except Exception as e:
                feeds[url] = ('error', str(e))
        st, data = feeds[url]
        if st != 'ok':
            out[d.isoformat()] = {'status': 'error', 'reason': data, 'url': url}
            continue
        ev = []
        for x in data:
            if x.get('country') != 'USD':
                continue
            t = datetime.fromisoformat(x['date']).astimezone(ET)
            if t.date() != d:
                continue
            ev.append({'event': x.get('title'), 'impact': x.get('impact'),
                       'time_et': t.strftime('%H:%M'), 'time_rome': t.astimezone(ROME).strftime('%H:%M'),
                       'datetime_et': t.isoformat(), 'forecast': x.get('forecast') or None,
                       'previous': x.get('previous') or None})
        ev.sort(key=lambda e: e['datetime_et'])
        out[d.isoformat()] = {'status': 'ok', 'url': url, 'events': ev}
    return out


# ---------- earnings ----------
TIME = {'time-pre-market': 'bmo', 'time-after-hours': 'amc', 'time-not-supplied': 'unknown'}


def earnings_for(days, watch):
    out = {}
    for d in days:
        url = NQ_EARN.format(d.isoformat())
        try:
            r = fetch(url)
            rows = ((r or {}).get('data') or {}).get('rows')
            if rows is None:
                rows = []   # Nasdaq returns data.rows = null on days with no reports
            hits = [{'symbol': x['symbol'], 'name': x.get('name'), 'time': TIME.get(x.get('time'), x.get('time')),
                     'eps_forecast': x.get('epsForecast') or None, 'market_cap': x.get('marketCap') or None,
                     'fiscal_quarter': x.get('fiscalQuarterEnding') or None}
                    for x in rows if x.get('symbol') in watch]
            out[d.isoformat()] = {'status': 'ok', 'url': url, 'reports_total': len(rows), 'watched': hits}
        except Exception as e:
            out[d.isoformat()] = {'status': 'error', 'url': url, 'reason': str(e)}
        time.sleep(0.5)
    return out


def get_universe():
    try:
        sys.path.insert(0, HERE)
        import book   # read-only use of book.universe(); no positions are touched
        u = book.universe()
        if u:
            return u, 'book.universe() (live OKX stock perps, 24h vol >= $2M)'
        raise RuntimeError('empty universe')
    except Exception as e:
        files = sorted(f[:-5] for f in os.listdir(os.path.join(DATA, '1d')) if f.endswith('.json'))
        return files, f'fallback: data/okx-stocks/1d cache names (book.universe failed: {str(e)[:120]})'


def main():
    now = datetime.now(timezone.utc)
    now_et = now.astimezone(ET)
    D = date.fromisoformat(sys.argv[1]) if len(sys.argv) > 1 else now_et.date()
    nxt = next_trading(D, 2)
    prev = prev_trading(D)
    open_et = datetime(D.year, D.month, D.day, 9, 30, tzinfo=ET)

    universe, usrc = get_universe()
    watch = set(universe) | set(MEGACAPS)

    macro = macro_for([D, nxt[0]], now_et)
    earn_days = [prev] + ([D] if is_trading(D) else []) + nxt
    earn = earnings_for(earn_days, watch)
    try:
        m = fetch(NQ_MKT)['data']
        market = {'status': 'ok', 'trade_date': m.get('trade_Date'), 'is_business_day': m.get('isBusinessDay'),
                  'open': m.get('openRaw'), 'close': m.get('closeRaw'), 'next_trade_date': m.get('nextTradeDate'),
                  'previous_trade_date': m.get('previousTradeDate'), 'indicator': m.get('marketIndicator')}
        if (m.get('trade_Date') or '')[:10] == D.isoformat():
            market['close_matches_calendar'] = (m.get('closeRaw') or '')[11:16] == ('13:00' if half_day(D) else '16:00')
    except Exception as e:
        market = {'status': 'error', 'reason': str(e)}

    # ---- tags (definitions in the docstring) ----
    def hi(day_iso, lo=None, hi_t='16:00'):
        md = macro.get(day_iso, {})
        if md.get('status') != 'ok':
            return None
        return any(e['impact'] == 'High' and e['time_et'] <= hi_t and (lo is None or e['time_et'] > lo)
                   for e in md['events'])

    def title_any(day_iso, pred):
        md = macro.get(day_iso, {})
        return None if md.get('status') != 'ok' else any(pred(e['event'] or '') for e in md['events'])

    def earn_hit(names, react_today):
        res = False
        for di, times in ([(prev.isoformat(), {'amc'}), (D.isoformat(), {'bmo', 'unknown'})] if react_today
                          else [(D.isoformat(), {'amc'})]):
            e = earn.get(di)
            if e is None:
                continue          # D not a trading day
            if e['status'] != 'ok':
                return None
            res = res or any(h['symbol'] in names and h['time'] in times for h in e['watched'])
        return res

    Ds = D.isoformat()
    ox = monthly_opex(D.year, D.month)
    tags = {
        'macro_high_impact_today': hi(Ds),
        'macro_high_impact_preopen': hi(Ds, None, '09:30'),
        'macro_high_impact_intraday': hi(Ds, '09:30', '16:00'),
        'macro_high_impact_next_day': hi(nxt[0].isoformat()),
        'fomc_today': title_any(Ds, lambda t: any(k in t for k in ('FOMC Statement', 'Federal Funds Rate', 'FOMC Press Conference'))),
        'fed_speaker_today': title_any(Ds, lambda t: 'Speaks' in t and any(k in t for k in ('FOMC', 'Fed Chair', 'Powell'))),
        'earnings_in_universe_today': earn_hit(set(universe), True),
        'earnings_in_universe_amc_today': earn_hit(set(universe), False),
        'earnings_megacap_today': earn_hit(set(MEGACAPS), True),
        'earnings_megacap_amc_today': earn_hit(set(MEGACAPS), False),
        'monthly_opex': D == ox,
        'quad_witching': D == ox and D.month in (3, 6, 9, 12),
        'opex_week': ox - timedelta(ox.weekday()) <= D <= ox - timedelta(ox.weekday()) + timedelta(4),
        'month_end': is_trading(D) and next_trading(D)[0].month != D.month,
        'month_start': is_trading(D) and prev.month != D.month,
        'half_day': bool(half_day(D)),
        'pre_holiday': bool(holiday(D + timedelta(1 if D.weekday() < 4 else 7 - D.weekday()))),
        'not_trading_day': not is_trading(D),
    }
    fed = [dict(e, day=di) for di in (Ds, nxt[0].isoformat()) for e in macro.get(di, {}).get('events', [])
           if 'Speaks' in (e['event'] or '') or 'FOMC' in (e['event'] or '') or 'Beige Book' in (e['event'] or '')]

    snap = {
        'kind': 'log-only', 'note': 'pre-open context snapshot; does not affect trades (see CHANGELOG 2026-11-24)',
        'session_date': Ds, 'generated_at': now.astimezone(ROME).isoformat(timespec='seconds'),
        'generated_at_et': now_et.isoformat(timespec='seconds'),
        'hindsight': now_et >= open_et,   # true = written at/after the 09:30 ET open (backfill), not a pre-open read
        'session': {'trading_day': is_trading(D), 'holiday': holiday(D), 'half_day': half_day(D),
                    'open_et': '09:30', 'close_et': '13:00' if half_day(D) else '16:00',
                    'open_rome': open_et.astimezone(ROME).strftime('%H:%M'),
                    'prev_trading_day': prev.isoformat(), 'next_trading_days': [x.isoformat() for x in nxt],
                    'monthly_opex_date': ox.isoformat(), 'market_info': market},
        'universe': {'source': usrc, 'symbols': universe, 'megacaps': MEGACAPS},
        'macro': macro,
        'fed_and_fomc': fed,
        'earnings': earn,
        'tags': tags,
        'x_read': {'status': 'pending', 'reason': 'filled by the separate x_read agent run',
                   'accounts_file': 'scripts/okx-stocks/context_x_accounts.json'},
        'sources': SOURCES,
    }
    os.makedirs(DATA, exist_ok=True)
    p = os.path.join(DATA, f'context-{Ds}.json')
    with open(p, 'w') as f:
        json.dump(snap, f, indent=1)
    with open(os.path.join(DATA, 'context.jsonl'), 'a') as f:
        f.write(json.dumps(snap, separators=(',', ':')) + '\n')

    # ---- short print ----
    print(f'context {Ds} -> {p}  (hindsight={snap["hindsight"]})')
    print('session:', json.dumps(snap['session'], default=str)[:400])
    for di, md in macro.items():
        if md['status'] != 'ok':
            print(f'macro {di}: ERROR {md["reason"]}')
            continue
        print(f'macro {di}:')
        for e in md['events']:
            if e['impact'] in ('High', 'Medium', 'Holiday') or 'Speaks' in e['event']:
                print(f"  {e['time_et']} ET / {e['time_rome']} Rome  {e['impact']:<7} {e['event']}  f={e['forecast']} p={e['previous']}")
    for di, e in earn.items():
        print(f'earnings {di}: ' + (f"ERROR {e['reason']}" if e['status'] != 'ok' else
              f"{e['reports_total']} reports; watched: " + (', '.join(f"{h['symbol']}({h['time']})" for h in e['watched']) or 'none')))
    print('tags:', json.dumps(tags))
    bad = [s for s in SOURCES if s['status'] != 'ok']
    print(f'sources: {len(SOURCES) - len(bad)} ok, {len(bad)} error' + ''.join(f"\n  ERR {s['url']}: {s['reason']}" for s in bad))


if __name__ == '__main__':
    main()
