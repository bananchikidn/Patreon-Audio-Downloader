// ==UserScript==
// @name         Media Downloader
// @namespace    http://tampermonkey.net/
// @version      1.5.1
// @description  Download the current audio/video, or every audio in a Patreon collection, with auto names, cover art and a progress bar
// @match        *://*/*
// @noframes
// @connect      *
// @require      https://cdn.jsdelivr.net/npm/browser-id3-writer@4.4.0/dist/browser-id3-writer.min.js
// @grant        GM_download
// @grant        GM_xmlhttpRequest
// @grant        GM_registerMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_listValues
// @grant        GM_deleteValue
// ==/UserScript==

(function () {
    'use strict';

    const CONFIG = {
        includeArtist: true,    // filename: "Artist - Title"
        maxCoverSize: 1200,     // cover art downscaled to this many pixels max
        delayMs: 2000,          // pause between files in a collection download
        numberFiles: true,      // collection files get "001 - " prefix, oldest first
        useSubfolder: true,     // collection files go into a folder named after the collection
        skipAlreadyDownloaded: true
    };

    const BTN_ID = 'tm-media-dl-btn-v2';
    const OLD_BTN_ID = 'tm-media-dl-btn';
    const COL_BTN_ID = 'tm-media-dl-collection-btn';
    const BTN_LABEL = '⬇ MP3';
    const COL_LABEL = '⬇ Collection';
    const COL_RUNNING_LABEL = '■ Stop';
    const log = (...a) => console.log('[MediaDL]', ...a);

    // ---------- Progress panel ----------

    const PROG = (() => {
        let root = null, refs = null, closeTimer = null;

        const mk = (tag, css) => {
            const e = document.createElement(tag);
            if (css) Object.assign(e.style, css);
            return e;
        };

        function makeBar() {
            const track = mk('div', { height: '6px', background: '#444', borderRadius: '3px', overflow: 'hidden', marginBottom: '8px' });
            const fill = mk('div', { height: '100%', width: '0%', background: '#8b5cf6', transition: 'width .2s' });
            track.appendChild(fill);
            return { track, fill };
        }

        function build() {
            root = mk('div', {
                position: 'fixed', bottom: '108px', right: '20px', width: '290px',
                zIndex: '2147483647', background: '#1b1b1b', color: '#fff',
                border: '1px solid #555', borderRadius: '8px', padding: '10px 12px',
                fontSize: '12px', fontFamily: 'system-ui, sans-serif', lineHeight: '1.4',
                boxShadow: '0 4px 16px rgba(0,0,0,.5)', boxSizing: 'border-box'
            });
            root.id = 'tm-media-dl-progress';

            const title = mk('div', { fontWeight: '600', marginBottom: '6px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' });
            const note = mk('div', { color: '#bbb', marginBottom: '6px', display: 'none' });

            const overallWrap = mk('div');
            const overallText = mk('div', { marginBottom: '3px' });
            const overallBar = makeBar();
            overallWrap.append(overallText, overallBar.track);

            const currentWrap = mk('div');
            const currentText = mk('div', { marginBottom: '3px', color: '#ccc', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' });
            const currentBar = makeBar();
            currentWrap.append(currentText, currentBar.track);

            const btn = mk('button', {
                display: 'none', padding: '4px 10px', background: '#333', color: '#fff',
                border: '1px solid #666', borderRadius: '5px', cursor: 'pointer', fontSize: '12px'
            });

            root.append(title, note, overallWrap, currentWrap, btn);
            refs = { title, note, overallWrap, overallText, overallBar, currentWrap, currentText, currentBar, btn };
        }

        function ensure() {
            if (!root) build();
            if (!document.documentElement.contains(root)) {
                (document.body || document.documentElement).appendChild(root);
            }
            return refs;
        }

        const pct = f => Math.max(0, Math.min(100, Math.round(f * 100))) + '%';

        return {
            show(title) {
                clearTimeout(closeTimer);
                const r = ensure();
                r.title.textContent = title;
                r.note.style.display = 'none';
                r.note.style.color = '#bbb';
                r.overallWrap.style.display = 'block';
                r.currentWrap.style.display = 'block';
                r.overallBar.fill.style.width = '0%';
                r.currentBar.fill.style.width = '0%';
                r.overallText.textContent = '';
                r.currentText.textContent = '';
                r.btn.style.display = 'none';
                r.btn.onclick = null;
            },
            title(t) { ensure().title.textContent = t; },
            note(t) {
                const r = ensure();
                r.note.textContent = t;
                r.note.style.display = t ? 'block' : 'none';
            },
            overall(frac, text) {
                const r = ensure();
                r.overallBar.fill.style.width = pct(frac);
                r.overallText.textContent = `${text}  ·  ${pct(frac)}`;
            },
            hideOverall() { ensure().overallWrap.style.display = 'none'; },
            current(frac, text) {
                const r = ensure();
                r.currentBar.fill.style.width = pct(frac);
                r.currentText.textContent = text;
            },
            button(label, handler) {
                const r = ensure();
                r.btn.textContent = label;
                r.btn.onclick = handler;
                r.btn.style.display = 'inline-block';
            },
            finish(text, autoCloseMs) {
                const r = ensure();
                r.overallWrap.style.display = 'none';
                r.currentWrap.style.display = 'none';
                r.note.textContent = text;
                r.note.style.display = 'block';
                r.note.style.color = '#fff';
                r.btn.textContent = 'Close';
                r.btn.onclick = () => PROG.close();
                r.btn.style.display = 'inline-block';
                if (autoCloseMs) closeTimer = setTimeout(() => PROG.close(), autoCloseMs);
            },
            close() {
                clearTimeout(closeTimer);
                if (root) root.remove();
            }
        };
    })();

    // ---------- Finding media (single download) ----------

    function findActiveMedia() {
        const mediaEls = [...document.querySelectorAll('audio, video')];
        let el = mediaEls.find(m => !m.paused && !m.ended && m.currentTime > 0);
        if (!el) el = mediaEls.find(m => m.currentSrc || m.src);
        return el;
    }

    function getMediaUrl(el) {
        return el ? (el.currentSrc || el.src || null) : null;
    }

    // ---------- Metadata ----------

    function getTitle() {
        const el = document.querySelector('[data-tag="post-title"]') || document.querySelector('h1');
        const og = document.querySelector('meta[property="og:title"]')?.content;
        let t = (el?.textContent || og || document.title || 'media').trim();
        return t.replace(/\s*\|\s*.+ on Patreon\s*$/i, '').trim();
    }

    function getArtist() {
        const m = document.title.match(/\|\s*(.+?)\s+on Patreon/i);
        if (m) return m[1].trim();
        const site = document.querySelector('meta[property="og:site_name"]')?.content;
        return (site || location.hostname.replace(/^www\./, '')).trim();
    }

    function findCoverUrl(media) {
        if (media.poster) return media.poster;
        let node = media.parentElement;
        for (let i = 0; i < 5 && node; i++, node = node.parentElement) {
            const img = [...node.querySelectorAll('img')]
                .find(im => (im.naturalWidth || im.width) >= 80 && im.currentSrc);
            if (img) return img.currentSrc;
        }
        return document.querySelector('meta[property="og:image"]')?.content || null;
    }

    function sanitize(s) {
        return String(s)
            .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
            .replace(/\s+/g, ' ')
            .replace(/^\.+|[. ]+$/g, '')
            .trim()
            .slice(0, 150);
    }

    function buildBaseName(title, artist) {
        const name = CONFIG.includeArtist && artist ? `${artist} - ${title}` : title;
        return sanitize(name) || 'media';
    }

    // ---------- Helpers ----------

    function gmFetch(url, onProgress) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                responseType: 'arraybuffer',
                onprogress: e => {
                    if (onProgress && e.lengthComputable) onProgress(e.loaded / e.total);
                },
                onload: r => (r.status >= 200 && r.status < 300)
                    ? resolve(r)
                    : reject(new Error('HTTP ' + r.status)),
                onerror: () => reject(new Error('Network error')),
                ontimeout: () => reject(new Error('Request timed out'))
            });
        });
    }

    async function toJpeg(buffer) {
        const bmp = await createImageBitmap(new Blob([buffer]));
        const scale = Math.min(1, CONFIG.maxCoverSize / Math.max(bmp.width, bmp.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(bmp.width * scale);
        canvas.height = Math.round(bmp.height * scale);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', 0.92));
        return blob.arrayBuffer();
    }

    function looksLikeMp3(buf) {
        const b = new Uint8Array(buf, 0, 4);
        return (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) ||
               (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0);
    }

    function getExt(url, headers, isMp3) {
        if (isMp3) return 'mp3';
        try {
            const m = new URL(url, location.href).pathname.match(/\.(\w{2,4})$/);
            if (m) return m[1].toLowerCase();
        } catch {}
        const ct = ((headers || '').match(/content-type:\s*([^\s;]+)/i) || [])[1] || '';
        return ({
            'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
            'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/webm': 'webm',
            'video/mp4': 'mp4', 'video/webm': 'webm'
        })[ct] || 'mp3';
    }

    function saveBlobAnchor(blob, name) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    // Saves into a subfolder via GM_download (needs Tampermonkey's "Browser API" download mode),
    // and falls back to a plain download if that isn't available.
    function saveBlob(blob, name, folder) {
        if (!folder) return saveBlobAnchor(blob, name);
        const url = URL.createObjectURL(blob);
        let fell = false;
        const fallback = () => {
            if (fell) return;
            fell = true;
            saveBlobAnchor(blob, name);
        };
        try {
            GM_download({
                url,
                name: `${folder}/${name}`,
                onload: () => setTimeout(() => URL.revokeObjectURL(url), 5000),
                onerror: fallback
            });
        } catch (e) {
            fallback();
        }
    }

    function setColBtn(text) {
        const b = document.getElementById(COL_BTN_ID);
        if (b) b.textContent = text;
    }

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    // ---------- Core: fetch audio, tag it, save it ----------

    async function fetchAndSave({ url, title, artist, coverUrl, base, folder, onProgress, onStage }) {
        const res = await gmFetch(url, onProgress);
        const audio = res.response;
        const isMp3 = looksLikeMp3(audio);
        const ext = getExt(url, res.responseHeaders, isMp3);

        let cover = null;
        if (coverUrl) {
            try {
                onStage?.('Fetching cover art…');
                const coverRes = await gmFetch(new URL(coverUrl, location.href).href);
                cover = await toJpeg(coverRes.response);
            } catch (e) {
                console.warn('Cover art skipped:', e);
            }
        }

        onStage?.('Tagging & saving…');
        if (isMp3) {
            const writer = new ID3Writer(audio);
            writer.setFrame('TIT2', title).setFrame('TPE1', [artist]);
            if (cover) writer.setFrame('APIC', { type: 3, data: cover, description: 'Cover' });
            writer.addTag();
            saveBlob(writer.getBlob(), `${base}.${ext}`, folder);
        } else {
            saveBlob(new Blob([audio]), `${base}.${ext}`, folder);
            if (cover) saveBlob(new Blob([cover], { type: 'image/jpeg' }), `${base}.jpg`, folder);
        }
    }

    // ---------- Single download ----------

    let busy = false;

    async function downloadCurrentMedia() {
        if (busy) return;

        const el = findActiveMedia();
        const url = getMediaUrl(el);

        if (!url) {
            alert('No playable media source found on this page.');
            return;
        }
        if (url.startsWith('blob:') || url.startsWith('mediasource:')) {
            alert('This media is streamed via MediaSource/blob URLs (likely DRM-protected or chunked). Direct download isn\'t possible.');
            return;
        }

        const title = getTitle();
        const artist = getArtist();
        const base = buildBaseName(title, artist);

        PROG.show(base);
        PROG.hideOverall();
        PROG.current(0, 'Downloading… 0%');

        if (el.tagName === 'VIDEO') {
            GM_download({
                url,
                name: `${base}.${getExt(url, '', false)}`,
                onprogress: e => {
                    if (e && e.total > 0) PROG.current(e.loaded / e.total, `Downloading… ${Math.round(e.loaded / e.total * 100)}%`);
                },
                onload: () => PROG.finish('Saved ✓', 3000),
                onerror: err => {
                    console.error('GM_download failed', err);
                    PROG.close();
                    alert('Download failed: ' + (err?.error || 'unknown error'));
                }
            });
            return;
        }

        busy = true;
        try {
            await fetchAndSave({
                url, title, artist, base,
                coverUrl: findCoverUrl(el),
                onProgress: p => PROG.current(p, `Downloading… ${Math.round(p * 100)}%`),
                onStage: s => PROG.current(1, s)
            });
            PROG.finish('Saved ✓', 3000);
        } catch (err) {
            console.error('Media download failed', err);
            PROG.close();
            alert('Download failed: ' + err.message);
        } finally {
            busy = false;
        }
    }

    // ---------- Collection download ----------

    const getCollectionId = () => (location.pathname.match(/\/collection\/(\d+)/) || [])[1] || null;

    function getCollectionName() {
        const h = document.querySelector('h1');
        return sanitize(h?.textContent || document.title.replace(/\s*\|.*$/, '') || 'Collection');
    }

    // Patreon requires the creator's campaign ID alongside the collection ID.
    // Tries several sources, then asks you as a last resort. Result is cached per collection.
    async function getCampaignId(collectionId) {
        const cacheKey = 'campaign_for_' + collectionId;
        const cached = GM_getValue(cacheKey, '');
        if (cached) return cached;

        let found = null;

        // 1) Patreon's collection endpoint
        try {
            const r = await fetch(`https://www.patreon.com/api/collection/${collectionId}?json-api-version=1.0`, {
                credentials: 'include',
                headers: { 'Accept': 'application/json' }
            });
            if (r.ok) {
                const j = await r.json();
                log('collection API', j);
                found = j.data?.relationships?.campaign?.data?.id
                    || j.data?.attributes?.campaign_id
                    || null;
            } else {
                console.warn('[MediaDL] collection API HTTP', r.status);
            }
        } catch (e) {
            console.warn('[MediaDL] collection API failed', e);
        }

        // 2) Requests the page itself already made
        if (!found) {
            for (const e of performance.getEntriesByType('resource')) {
                const m = decodeURIComponent(e.name).match(/filter\[campaign_id\]=(\d+)/);
                if (m) { found = m[1]; break; }
            }
        }

        // 3) The collection page's HTML
        if (!found) {
            try {
                const html = await (await fetch(`https://www.patreon.com/collection/${collectionId}`, { credentials: 'include' })).text();
                const m = html.match(/"campaign"\s*:\s*\{\s*"data"\s*:\s*\{\s*"id"\s*:\s*"(\d+)"/)
                    || html.match(/"campaign_id"\s*:\s*"?(\d+)/)
                    || html.match(/\/api\/campaigns\/(\d+)/);
                if (m) found = m[1];
            } catch (e) {
                console.warn('[MediaDL] page HTML lookup failed', e);
            }
        }

        // 4) Ask
        if (!found) {
            const v = prompt('Could not detect the creator\'s campaign ID automatically.\nIf you have it, paste it here (otherwise cancel).');
            if (v && /^\d+$/.test(v.trim())) found = v.trim();
        }

        if (found) {
            log('Campaign ID', found);
            GM_setValue(cacheKey, String(found));
        }
        return found ? String(found) : null;
    }

    // Parameter sets to try, from "most like Patreon's own site" to "bare minimum".
    function buildParams(collectionId, campaignId, cursor, variant) {
        const p = new URLSearchParams({
            'include': 'audio,user',
            'fields[media]': 'id,image_urls,display,download_url,metadata,file_name',
            'fields[user]': 'image_url,full_name,url',
            'filter[campaign_id]': campaignId,
            'filter[collection_id]': collectionId,
            'filter[contains_exclusive_posts]': 'true',
            'filter[is_draft]': 'false',
            'json-api-use-default-includes': 'false',
            'json-api-version': '1.0'
        });
        if (variant === 0) {
            p.set('sort', '-published_at');
            p.set('page[count]', '20');
        } else if (variant === 1) {
            p.set('page[count]', '20');
        } else {
            p.delete('fields[media]');
            p.delete('fields[user]');
        }
        if (cursor) p.set('page[cursor]', cursor);
        return p;
    }

    async function apiGet(params) {
        const r = await fetch('https://www.patreon.com/api/posts?' + params, {
            credentials: 'include',
            headers: { 'Accept': 'application/json' }
        });
        if (!r.ok) {
            const body = await r.text().catch(() => '');
            const err = new Error(`Patreon API returned HTTP ${r.status}`);
            err.status = r.status;
            err.body = body;
            throw err;
        }
        return r.json();
    }

    async function fetchCollectionPosts(collectionId) {
        PROG.current(0, 'Finding creator…');
        const campaignId = await getCampaignId(collectionId);
        if (!campaignId) throw new Error('Could not determine the creator\'s campaign ID.');

        const posts = [];
        let cursor = null;
        let variant = null;   // chosen on the first page

        do {
            let json;
            if (variant === null) {
                let lastErr;
                for (let v = 0; v <= 2; v++) {
                    try {
                        json = await apiGet(buildParams(collectionId, campaignId, cursor, v));
                        variant = v;
                        log('Using request variant', v);
                        break;
                    } catch (e) {
                        lastErr = e;
                        console.warn('[MediaDL] variant', v, 'failed:', e.status, e.body);
                        if (e.status !== 400) throw e;
                    }
                }
                if (!json) {
                    GM_setValue('campaign_for_' + collectionId, '');   // cached ID may be wrong; re-detect next time
                    const detail = (lastErr.body || '').slice(0, 300);
                    throw new Error(lastErr.message + (detail ? '\n\nPatreon said:\n' + detail : ''));
                }
            } else {
                json = await apiGet(buildParams(collectionId, campaignId, cursor, variant));
            }
            log('API page', json);

            const included = {};
            (json.included || []).forEach(i => { included[i.type + ':' + i.id] = i; });

            for (const p of json.data || []) {
                const audioRef = p.relationships?.audio?.data;
                const media = audioRef ? included['media:' + audioRef.id] : null;
                const userRef = p.relationships?.user?.data;
                const user = userRef ? included['user:' + userRef.id] : null;
                posts.push({
                    id: p.id,
                    title: p.attributes?.title || 'Untitled',
                    publishedAt: p.attributes?.published_at || '',
                    audioUrl: media?.attributes?.download_url || null,
                    artist: user?.attributes?.full_name || null,
                    cover: p.attributes?.image?.large_url || p.attributes?.image?.url || null
                });
            }

            cursor = json.meta?.pagination?.cursors?.next || null;
            PROG.current(0, `Listing posts… ${posts.length} found`);
        } while (cursor);

        return posts;
    }

    let colRunning = false;
    let colCancel = false;

    async function downloadCollection(collectionId, collectionName) {
        if (colRunning) {
            colCancel = true;
            setColBtn('Stopping…');
            PROG.note('Stopping after the current file…');
            return;
        }

        const id = collectionId || getCollectionId();
        if (!id) {
            alert('Open a collection page first (URL contains /collection/…).');
            return;
        }

        colRunning = true;
        colCancel = false;
        setColBtn(COL_RUNNING_LABEL);

        const name = collectionName || getCollectionName();
        PROG.show(`Collection: ${name}`);
        PROG.hideOverall();
        PROG.button('Stop', () => downloadCollection());

        try {
            const posts = await fetchCollectionPosts(id);
            const withAudio = posts.filter(p => p.audioUrl);
            if (!withAudio.length) {
                PROG.close();
                alert(`Found ${posts.length} posts but none had downloadable audio.\nOpen the console (F12) and check the "[MediaDL] API page" logs.`);
                return;
            }

            const folder = CONFIG.useSubfolder ? sanitize(name) : null;
            const fallbackArtist = getArtist();
            const total = posts.length;
            let done = 0, skipped = 0, failed = 0;

            // oldest -> newest by publish date, so numbering is stable
            const ordered = [...posts].sort((a, b) => (a.publishedAt || '').localeCompare(b.publishedAt || ''));

            PROG.show(`Collection: ${name}`);
            PROG.button('Stop', () => downloadCollection());

            for (let i = 0; i < ordered.length; i++) {
                if (colCancel) break;
                const p = ordered[i];
                const overallText = `Post ${i + 1} of ${total}  ·  ${done} saved`;
                PROG.overall(i / total, overallText);

                if (!p.audioUrl) {
                    console.log('[MediaDL] skipped (no audio URL):', p.title, 'https://www.patreon.com/posts/' + p.id);
                    skipped++;
                    continue;
                }

                const key = 'dl_' + p.id;
                if (CONFIG.skipAlreadyDownloaded && GM_getValue(key, false)) { skipped++; continue; }

                const artist = p.artist || fallbackArtist;
                const num = CONFIG.numberFiles ? String(i + 1).padStart(String(total).length, '0') + ' - ' : '';
                const base = num + buildBaseName(p.title, artist);

                PROG.current(0, `${p.title}  ·  0%`);
                try {
                    await fetchAndSave({
                        url: p.audioUrl,
                        title: p.title,
                        artist,
                        coverUrl: p.cover,
                        base,
                        folder,
                        onProgress: pr => {
                            PROG.current(pr, `${p.title}  ·  ${Math.round(pr * 100)}%`);
                            PROG.overall((i + pr) / total, overallText);
                        },
                        onStage: s => PROG.current(1, `${p.title}  ·  ${s}`)
                    });
                    GM_setValue(key, true);
                    done++;
                } catch (e) {
                    failed++;
                    console.error('[MediaDL] failed:', p.title, e);
                }
                await sleep(CONFIG.delayMs);
            }

            PROG.finish(`${colCancel ? 'Stopped' : 'Finished'} — ${done} saved, ${skipped} skipped, ${failed} failed`);
        } catch (err) {
            console.error('[MediaDL] collection download failed', err);
            PROG.close();
            alert('Collection download failed: ' + err.message);
        } finally {
            colRunning = false;
            colCancel = false;
            setColBtn(COL_LABEL);
        }
    }

    // ---------- UI ----------

    GM_registerMenuCommand('Download current media', downloadCurrentMedia);
    GM_registerMenuCommand('Download this collection', () => downloadCollection());
    GM_registerMenuCommand('Reset download history', () => {
        if (!confirm('Forget which posts were already downloaded?')) return;
        GM_listValues().filter(k => k.startsWith('dl_')).forEach(k => GM_deleteValue(k));
        alert('History cleared.');
    });

    function baseButtonStyle(btn, bottom) {
        Object.assign(btn.style, {
            position: 'fixed',
            bottom,
            right: '20px',
            zIndex: '2147483647',
            padding: '8px 12px',
            background: '#222',
            color: '#fff',
            border: '1px solid #555',
            borderRadius: '6px',
            cursor: 'pointer',
            fontSize: '13px',
            opacity: '0.9',
            pointerEvents: 'auto',
            display: 'block',
            visibility: 'visible'
        });
    }

    function createButton() {
        document.getElementById(OLD_BTN_ID)?.remove();
        if (document.getElementById(BTN_ID)) return;

        const btn = document.createElement('button');
        btn.id = BTN_ID;
        btn.textContent = BTN_LABEL;
        btn.addEventListener('click', downloadCurrentMedia);
        baseButtonStyle(btn, '20px');
        (document.body || document.documentElement).appendChild(btn);
    }

    // Collection button: only shown on /collection/ pages
    function syncCollectionButton() {
        const onCollection = !!getCollectionId();
        let btn = document.getElementById(COL_BTN_ID);

        if (!onCollection) {
            btn?.remove();
            return;
        }
        if (btn) return;

        btn = document.createElement('button');
        btn.id = COL_BTN_ID;
        btn.textContent = colRunning ? COL_RUNNING_LABEL : COL_LABEL;
        btn.addEventListener('click', () => downloadCollection());
        baseButtonStyle(btn, '64px');
        (document.body || document.documentElement).appendChild(btn);
    }

    // Small download buttons on each card of the collections overview page
    function injectCardButtons() {
        document.querySelectorAll('a[href*="/collection/"]').forEach(a => {
            if (a.dataset.tmDl) return;
            const m = a.getAttribute('href').match(/\/collection\/(\d+)/);
            if (!m) return;
            if (!a.querySelector('img') && a.textContent.trim().length < 2) return;
            a.dataset.tmDl = '1';

            const b = document.createElement('span');
            b.textContent = '⬇';
            b.title = 'Download all audio in this collection';
            Object.assign(b.style, {
                position: 'absolute', top: '8px', right: '8px', zIndex: '10',
                background: '#222', color: '#fff', border: '1px solid #555',
                borderRadius: '6px', padding: '2px 8px', cursor: 'pointer', fontSize: '14px'
            });
            if (getComputedStyle(a).position === 'static') a.style.position = 'relative';

            b.addEventListener('click', e => {
                e.preventDefault();
                e.stopPropagation();
                const name = sanitize((a.innerText || '').split('\n').map(s => s.trim()).find(Boolean) || 'Collection');
                if (confirm(`Download all audio in "${name}"?`)) downloadCollection(m[1], name);
            });
            a.appendChild(b);
        });
    }

    function refreshUI() {
        createButton();
        syncCollectionButton();
        injectCardButtons();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', refreshUI);
    } else {
        refreshUI();
    }

    let pending = false;
    new MutationObserver(() => {
        if (pending) return;
        pending = true;
        setTimeout(() => { pending = false; refreshUI(); }, 300);
    }).observe(document.documentElement, { childList: true, subtree: true });
})();
