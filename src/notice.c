/* Notices (lode/ui/notices.md): flyovers and anything else the relay passes on (doorbell, info, alert). One
 * notice at a time: a newer one replaces it. In the radar it waits (up to WAIT_SECS) while the detail pop-up is
 * open, then shows in the box over the scope's centre for its secs, styled by its kind; the detail pop-up opening
 * ends it. Cockpit mode takes it from notice_current(). */
#include "notice.h"
#include "chime.h"
#include "feed.h"
#include "logbook.h"
#include "popup.h"
#include "radar.h"
#include "theme.h"
#include "tlist.h"
#include "traffic.h"

#define WAIT_SECS   30      /* a notice not shown by then is dropped */
#define DEFAULT_SECS 15
#define BLINK       15      /* frames per blink of the headline ... */
#define BLINK_FOR   120     /* ... for this long */

static struct ar_notice cur;
static bool have;           /* cur is pending or showing */
static bool shown;          /* in the banner */
static bool local;          /* composed on the cart (notice_local): radar only */
static u32 got_at, shown_at;

void notice_check(void)
{
    const struct ar_notice *n;

    if (!feed_notice_waiting() || (have && local)) return;     /* an emergency alert first: the relay keeps it 30 s */
    if (feed_notice(&n) != FEED_OK || !n->id) return;
    cur = *n;
    local = FALSE;
    if (!cur.secs) cur.secs = DEFAULT_SECS;     /* cockpit pages are secs / 3: never 0 */
    if (cur.kind > AR_NK_ALERT) cur.kind = AR_NK_INFO;  /* a kind newer than this cart */
    have = TRUE;
    shown = FALSE;          /* the banner (if up) is rewritten with this one */
    got_at = vtimer;
    chime_notice(cur.chime);
}

void notice_local(const struct ar_notice *n)
{
    cur = *n;
    local = TRUE;
    have = TRUE;
    shown = FALSE;
    got_at = vtimer;
}

/* ------------------------------------------------------------ radar box */

/* Select the notice's aircraft, if the relay matched one and it's in the track table. */
static void select_it(void)
{
    if (!(cur.nflags & AR_N_ICAO)) return;
    for (u16 i = 0; i < TR_MAX; i++)
        if (tracks[i].used && !memcmp(tracks[i].next.icao, cur.icao, 3)) {
            radar_select(i);
            tlist_rebuild();
            return;
        }
}

/* The look of each kind (AR_NK_*): the title's palette, its icon, and how long it blinks. An aircraft with an
 * emergency (AR_N_EMERG) looks like an alert without the icon. */
static bool loud(void) { return cur.kind == AR_NK_ALERT || (cur.nflags & AR_N_EMERG); }

static u16 head_pal(void)
{
    if (loud()) return PAL_TEXT_EMERG;                              /* red */
    switch (cur.kind) {
    case AR_NK_DOORBELL: return PAL_TEXT_LOW;                       /* green */
    case AR_NK_INFO:     return PAL_TEXT_HIGH;                      /* white: quiet */
    default:             return PAL2;                               /* the flyover's cyan */
    }
}

static u32 blink_for(void)
{
    if (loud()) return cur.secs * 60UL;                             /* the whole time */
    return cur.kind == AR_NK_INFO ? 0 : BLINK_FOR;
}

static void show(void)
{
    static const u8 icon[] = { 0, RADAR_ICON_INFO, RADAR_ICON_BELL, RADAR_ICON_ALERT };
    char text[4][AR_NOTICE_COLS];
    u8 pal[4] = { head_pal(), PAL0, PAL0, PAL1 };

    select_it();                            /* its blip gets the box; C opens its detail */
    memcpy(text, cur.text, 3 * AR_NOTICE_COLS);     /* rows of AR_NOTICE_COLS: the 4th is the hint */
    if (icon[cur.kind]) {                   /* icon, space, then the title (AR_NOTICE_TITLE characters) */
        memcpy(&text[0][2], cur.text, AR_NOTICE_TITLE);      /* from cur: no overlap (SGDK has no memmove) */
        text[0][0] = icon[cur.kind];
        text[0][1] = ' ';
    }
    memcpy(text[3], (cur.nflags & AR_N_ICAO) ? "C DETAILS      B DISMISS" : "               B DISMISS", AR_NOTICE_COLS);
    radar_box_open((const char *)text, pal, loud() ? PAL_TEXT_EMERG : PAL1);
    shown = TRUE;
    shown_at = vtimer;
}

void notice_banner_close(bool now)
{
    if (!have || !shown) return;
    have = shown = FALSE;
    radar_box_close(now);
}

void notice_radar_tick(void)
{
    if (!have) return;
    if (popup_is_open() || logbook_page_open()) {     /* the window covers the scope */
        if (shown) notice_banner_close(TRUE);   /* under the pop-up: gone without a show */
        else if (vtimer - got_at > WAIT_SECS * 60UL) have = FALSE;
        return;
    }
    if (!shown) {
        if (vtimer - got_at > WAIT_SECS * 60UL) have = FALSE;
        else show();
        return;
    }
    u32 t = vtimer - shown_at;
    if (t >= cur.secs * 60UL) {
        notice_banner_close(FALSE);
        return;
    }
    if (t < blink_for()) radar_box_pal(0, (t / BLINK) & 1 ? PAL0 : head_pal());
    else radar_box_pal(0, head_pal());
}

bool notice_banner_up(void) { return have && shown; }

void notice_select(void)
{
    if (notice_banner_up()) select_it();
}

/* ------------------------------------------------------------ cockpit, setup */

const struct ar_notice *notice_current(void)
{
    if (have && (local || vtimer - got_at > (WAIT_SECS + cur.secs) * 60UL)) have = FALSE;   /* alerts: radar only */
    return have ? &cur : NULL;
}

void notice_done(void) { have = shown = FALSE; }
void notice_drop(void) { have = shown = FALSE; }
