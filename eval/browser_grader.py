import base64
from itertools import combinations
import json
import sys

from playwright.sync_api import Error as PlaywrightError, sync_playwright


# Evaluate in a separate world so submitted scripts cannot redefine browser APIs used for scoring.
DOM_METRICS = r"""
(() => {
    function boxes(selector, predicate = e => Boolean(e.innerText?.trim())) {
        return Array.from(document.querySelectorAll(selector))
            .filter(e => e.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}) && predicate(e))
            .map(e => { const {left, right, top, bottom, width, height} = e.getBoundingClientRect();
                return {left, right, top, bottom, width, height}; })
            .filter(rect => rect.width > 0 && rect.height > 0);
    }
    const title = EXPECTED.title;
    const body = getComputedStyle(document.body);
    const root = getComputedStyle(document.documentElement);
    const standard = {
        heading: boxes('h1,h2,h3,h4,h5,h6', e => e.innerText.trim() === title).length > 0,
        white: body.color === 'rgb(255, 255, 255)',
        meta: !!document.querySelector('meta[name=viewport i][content*=width i]'),
        width: document.documentElement.scrollWidth <= window.innerWidth + 1
    };
    if (EXPECTED.color) {
        const channels = EXPECTED.color.slice(1).match(/../g).map(channel => parseInt(channel, 16));
        const target = 'rgb(' + channels.join(', ') + ')';
        const background = body.backgroundColor === 'rgba(0, 0, 0, 0)' ? root.backgroundColor : body.backgroundColor;
        standard.background = background === target;
    }
    if (EXPECTED.layout === 'sidebar-article') {
        standard.nav = boxes('nav', e => !!e.querySelector('a[href]') && Boolean(e.innerText.trim()));
        standard.article = boxes('article');
    }
    if (EXPECTED.layout === 'card-grid') {
        standard.cards = boxes('main article');
        standard.footer = boxes('footer');
    }
    return standard;
})()
"""


def side_by_side(left, right):
    vertical_overlap = min(left['bottom'], right['bottom']) - max(left['top'], right['top'])
    return left['right'] <= right['left'] + 1 and vertical_overlap >= min(left['height'], right['height']) / 2


def stacked(above, below):
    horizontal_overlap = min(above['right'], below['right']) - max(above['left'], below['left'])
    return above['bottom'] <= below['top'] + 1 and horizontal_overlap >= min(above['width'], below['width']) / 2


def nonoverlapping(a, b):
    return (a['right'] <= b['left'] + 1 or b['right'] <= a['left'] + 1
            or a['bottom'] <= b['top'] + 1 or b['bottom'] <= a['top'] + 1)


def sidebar_pair(metrics, matches):
    return next((nav for nav in metrics['nav'] for article in metrics['article'] if matches(nav, article)), None)


def cards_stacked(cards):
    ordered = sorted(cards, key=lambda card: card['top'])
    return len(ordered) >= 3 and all(stacked(a, b) for a, b in zip(ordered, ordered[1:]))


def desktop_grid(cards):
    return (len(cards) >= 3 and all(nonoverlapping(a, b) for a, b in combinations(cards, 2))
            and any(side_by_side(a, b) or side_by_side(b, a) for a, b in combinations(cards, 2)))


def footer_below_cards(metrics):
    return (len(metrics['cards']) >= 3
            and any(all(card['bottom'] <= footer['top'] + 1 for card in metrics['cards'])
                    for footer in metrics['footer']))


PIXEL_CHECKS = r"""
(async () => {
    const data = Uint8Array.from(atob(SCREENSHOT), c => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([data], {type: 'image/png'}));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    const nav = NAV;
    const target = REFERENCE;
    function matches(points, reference) {
        const count = points.filter(([x, y]) => {
            const pixel = context.getImageData(Math.round(x), Math.round(y), 1, 1).data;
            return reference.every((channel, index) => Math.abs(channel - pixel[index]) <= 18);
        }).length;
        return points.length > 0 && count / points.length >= 0.65;
    }
    const edges = [
        [4, 4], [bitmap.width - 5, 4],
        [4, bitmap.height - 5], [bitmap.width - 5, bitmap.height - 5]
    ];
    const sidebar = [];
    if (nav) {
        for (const x of [.18, .4, .6, .82]) {
            for (const y of [.2, .4, .6, .8]) {
                const point = [nav.left + x * nav.width, nav.top + y * nav.height];
                if (point[0] >= 0 && point[1] >= 0 && point[0] < bitmap.width - 1 && point[1] < bitmap.height - 1)
                    sidebar.push(point);
            }
        }
    }
    return {background: matches(edges, target.background), sidebar: matches(sidebar, target.sidebar)};
})()
"""


def evaluate_page(cdp, script, bindings=None):
    frame = cdp.send('Page.getFrameTree')['frameTree']['frame']['id']
    world = cdp.send('Page.createIsolatedWorld', {'frameId': frame, 'worldName': 'grader'})['executionContextId']
    declarations = ''.join(f'const {name} = {json.dumps(value)};\n' for name, value in (bindings or {}).items())
    result = cdp.send('Runtime.evaluate', {
        'expression': f'(() => {{ {declarations} return ({script}); }})()',
        'contextId': world, 'returnByValue': True, 'awaitPromise': True,
    })
    return result.get('result', {}).get('value')


def details_toggle(page):
    button = page.get_by_role('button', name='Show details', exact=True)
    message = page.get_by_text('Saved locally', exact=True)
    if button.count() != 1 or message.count() != 1 or not button.is_visible() or message.is_visible():
        return False
    button.click()
    first = message.is_visible()
    button.click()
    return first and not message.is_visible()


def grade_page(page, html, expected, checks):
    page.set_default_timeout(1500)
    page.route('**/*', lambda route: route.abort())
    page.set_content(html, wait_until='domcontentloaded', timeout=3000)
    cdp = page.context.new_cdp_session(page)
    mobile = evaluate_page(cdp, DOM_METRICS, {'EXPECTED': expected})
    if mobile is None:
        return
    checks['heading visible'] = mobile['heading']
    checks['white text'] = mobile['white']
    checks['responsive metadata'] = mobile['meta']
    checks['mobile layout'] = mobile['width']
    if 'color' in expected:
        checks['background color'] = mobile['background']

    try:
        checks['details toggle'] = details_toggle(page)
    except PlaywrightError:
        pass

    layout = expected.get('layout')
    if not layout:
        return
    page.set_viewport_size({'width': 1200, 'height': 800})
    evaluate_page(cdp, 'window.scrollTo(0, 0)')
    desktop = evaluate_page(cdp, DOM_METRICS, {'EXPECTED': expected})
    if desktop is None:
        return
    if layout == 'sidebar-article':
        nav = sidebar_pair(desktop, side_by_side)
        checks['desktop sidebar and article'] = desktop['width'] and nav is not None
        checks['mobile stacked sidebar and article'] = mobile['width'] and (
            sidebar_pair(mobile, lambda nav, article: stacked(nav, article) or stacked(article, nav)) is not None)
        if 'reference' in expected:
            screenshot = page.screenshot(animations='disabled', timeout=2500)
            colors = evaluate_page(cdp, PIXEL_CHECKS, {
                'SCREENSHOT': base64.b64encode(screenshot).decode('ascii'),
                'NAV': nav, 'REFERENCE': expected['reference'],
            })
            if colors:
                checks['reference page background'] = colors['background']
                checks['reference sidebar color'] = colors['sidebar']
    if layout == 'card-grid':
        checks['desktop multi-column card grid'] = desktop['width'] and desktop_grid(desktop['cards'])
        checks['mobile single-column cards'] = mobile['width'] and cards_stacked(mobile['cards'])
        checks['footer below cards'] = footer_below_cards(desktop) and footer_below_cards(mobile)


payload = json.load(sys.stdin)
html = base64.b64decode(payload['html'], validate=True).decode('utf-8', errors='replace')
expected = payload['expected']
checks = {'delivered': bool(html.strip()), 'heading visible': False, 'white text': False,
          'responsive metadata': False, 'mobile layout': False, 'details toggle': False}
if 'color' in expected:
    checks['background color'] = False
if expected.get('layout') == 'sidebar-article':
    checks.update({'desktop sidebar and article': False, 'mobile stacked sidebar and article': False})
if expected.get('layout') == 'card-grid':
    checks.update({'desktop multi-column card grid': False, 'mobile single-column cards': False, 'footer below cards': False})
if 'reference' in expected:
    checks.update({'reference page background': False, 'reference sidebar color': False})

if checks['delivered']:
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path='/usr/bin/chromium', headless=True,
            args=['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu', '--disable-background-networking',
                  '--disable-extensions', '--disable-features=WebRTC'])
        try:
            page = browser.new_page(viewport={'width': 390, 'height': 844}, device_scale_factor=1, service_workers='block')
            grade_page(page, html, expected, checks)
        except PlaywrightError:
            pass
        finally:
            browser.close()

passed = [name for name, value in checks.items() if value]
failed = [name for name, value in checks.items() if not value]
print(json.dumps({'score': len(passed) / len(checks) if checks['delivered'] else 0,
                  'mandatoryPassed': checks['delivered'], 'passed': passed, 'failed': failed}))
