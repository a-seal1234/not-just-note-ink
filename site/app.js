'use strict';

(() => {
  const REPO = 'praisesora/inkstudio';
  const RELEASES_PAGE_URL = `https://github.com/${REPO}/releases`;
  const API_URL = `https://api.github.com/repos/${REPO}/releases?per_page=8`;
  const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/`;
  const CACHE_KEY = 'inkstudio_releases_v1';
  const CACHE_TTL_MS = 10 * 60 * 1000;

  /* --------------------------------------------------------------------------
   * Utilities
   * -------------------------------------------------------------------------- */
  function safeReleaseUrl(raw) {
    if (typeof raw !== 'string') return RELEASES_PAGE_URL;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' && parsed.href.startsWith(DOWNLOAD_PREFIX)) {
        return parsed.href;
      }
    } catch {
      // fall through
    }
    return RELEASES_PAGE_URL;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let idx = 0;
    while (value >= 1024 && idx < units.length - 1) {
      value /= 1024;
      idx += 1;
    }
    return `${value.toFixed(idx >= 2 ? 1 : 0)} ${units[idx]}`;
  }

  function formatDate(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  }

  function detectVisitorOS() {
    const uaData = navigator.userAgentData && navigator.userAgentData.platform;
    const raw = (uaData || navigator.platform || navigator.userAgent || '').toLowerCase();
    if (raw.includes('win')) return 'windows';
    if (raw.includes('mac') || raw.includes('darwin')) return 'macos';
    if (raw.includes('linux') || raw.includes('x11')) return 'linux';
    return 'windows';
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  /* --------------------------------------------------------------------------
   * Release Asset Classification
   * -------------------------------------------------------------------------- */
  function isInternalUpdaterAsset(name) {
    const lower = name.toLowerCase();
    return (
      lower === 'latest.json' ||
      lower.endsWith('.sig') ||
      lower.endsWith('.nsis.zip') ||
      lower.endsWith('.msi.zip') ||
      lower.endsWith('.app.tar.gz') ||
      lower.endsWith('.appimage.tar.gz')
    );
  }

  function classifyAsset(asset) {
    const name = String(asset.name || '');
    const lower = name.toLowerCase();
    if (!name || isInternalUpdaterAsset(name)) return null;

    const url = safeReleaseUrl(asset.browser_download_url || asset.url);
    const size = Number(asset.size || 0);
    const downloads = Number(asset.download_count || 0);

    if (lower.endsWith('.exe')) {
      if (lower.includes('portable')) {
        const isArm = lower.includes('arm64') || lower.includes('aarch64');
        return {
          os: 'windows',
          priority: 3,
          label: isArm ? 'Portable version (ARM)' : 'Portable version',
          badge: 'Nothing to install, just run it. Good for a USB stick.',
          recommended: false,
          name,
          url,
          size,
          downloads,
        };
      }
      return {
        os: 'windows',
        priority: 1,
        label: 'Installer',
        badge: 'Get this one if you’re not sure. It updates itself.',
        recommended: true,
        name,
        url,
        size,
        downloads,
      };
    }
    if (lower.endsWith('.msi')) {
      return {
        os: 'windows',
        priority: 2,
        label: 'MSI installer',
        badge: 'For school and office computers.',
        recommended: false,
        name,
        url,
        size,
        downloads,
      };
    }
    if (lower.endsWith('.zip') && lower.includes('portable')) {
      const isArm = lower.includes('arm64') || lower.includes('aarch64');
      return {
        os: 'windows',
        priority: 3,
        label: isArm ? 'Portable version (ARM)' : 'Portable version',
        badge: 'Nothing to install: unzip and run. Good for a USB stick.',
        recommended: false,
        name,
        url,
        size,
        downloads,
      };
    }
    if (lower.endsWith('.dmg')) {
      const isArm = lower.includes('aarch64') || lower.includes('arm64');
      const isIntel = lower.includes('x64') || lower.includes('x86_64');
      const badge = isArm ? 'Beta. For M1 and newer, with macOS 12 or later.' : isIntel ? 'For older Intel Macs.' : 'For any Mac.';
      return {
        os: 'macos',
        priority: isArm ? 1 : 2,
        label: isArm ? 'Apple Silicon' : isIntel ? 'Intel' : 'Mac',
        badge,
        recommended: isArm || (!isArm && !isIntel),
        name,
        url,
        size,
        downloads,
      };
    }
    if (lower.endsWith('.appimage')) {
      return {
        os: 'linux',
        priority: 1,
        label: 'AppImage',
        badge: 'Works on any distro and updates itself.',
        recommended: true,
        name,
        url,
        size,
        downloads,
      };
    }
    if (lower.endsWith('.deb')) {
      return {
        os: 'linux',
        priority: 2,
        label: 'deb package',
        badge: 'For Ubuntu, Debian and Mint.',
        recommended: false,
        name,
        url,
        size,
        downloads,
      };
    }
    if (lower.endsWith('.rpm')) {
      return {
        os: 'linux',
        priority: 3,
        label: 'rpm package',
        badge: 'For Fedora.',
        recommended: false,
        name,
        url,
        size,
        downloads,
      };
    }
    return null;
  }

  function normalizeReleases(rawList) {
    if (!Array.isArray(rawList)) return [];
    return rawList
      .filter((r) => r && !r.draft)
      .map((r) => {
        const assets = Array.isArray(r.assets)
          ? r.assets.map(classifyAsset).filter(Boolean).sort((a, b) => a.priority - b.priority)
          : [];
        return {
          tag: String(r.tag_name || r.tag || ''),
          name: String(r.name || r.tag_name || r.tag || 'Release'),
          publishedAt: String(r.published_at || r.publishedAt || ''),
          prerelease: Boolean(r.prerelease),
          url: safeReleaseUrl(r.html_url || r.url || RELEASES_PAGE_URL),
          body: String(r.body || '').trim(),
          assets,
        };
      })
      .filter((r) => r.tag);
  }

  /* --------------------------------------------------------------------------
   * Release Loader (Static Snapshot + Cached Live GitHub API Fallback)
   * -------------------------------------------------------------------------- */
  async function loadSnapshot() {
    try {
      const res = await fetch('./releases.json', { cache: 'no-cache' });
      if (!res.ok) return null;
      const data = await res.json();
      if (!data || !Array.isArray(data.releases)) return null;
      return {
        generatedAt: data.generatedAt || null,
        releases: normalizeReleases(data.releases),
      };
    } catch {
      return null;
    }
  }

  function readSessionCache() {
    try {
      const raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || Date.now() - parsed.ts > CACHE_TTL_MS) return null;
      return normalizeReleases(parsed.releases);
    } catch {
      return null;
    }
  }

  function writeSessionCache(releases) {
    try {
      sessionStorage.setItem(CACHE_KEY, JSON.stringify({ ts: Date.now(), releases }));
    } catch {
      // ignore storage quota errors
    }
  }

  async function loadLiveReleases() {
    const cached = readSessionCache();
    if (cached && cached.length > 0) return cached;

    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 6000);
      const res = await fetch(API_URL, {
        headers: { Accept: 'application/vnd.github+json' },
        signal: controller.signal,
      });
      window.clearTimeout(timer);
      if (!res.ok) return null;
      const data = await res.json();
      const normalized = normalizeReleases(data);
      writeSessionCache(normalized);
      return normalized;
    } catch {
      return null;
    }
  }

  /* --------------------------------------------------------------------------
   * Release UI Rendering (Zero innerHTML with untrusted data)
   * -------------------------------------------------------------------------- */
  const releaseState = {
    releases: [],
    activeOs: detectVisitorOS(),
    source: 'snapshot',
  };

  function getLatestStable() {
    return (
      releaseState.releases.find((r) => !r.prerelease) ||
      releaseState.releases[0] ||
      null
    );
  }

  function versionOf(release) {
    return release.tag.replace(/^v/i, '');
  }

  function renderHeaderAndHero() {
    const latest = getLatestStable();
    const heroMeta = document.getElementById('hero-download-meta');
    const syncStatus = document.getElementById('sync-status');

    // The visitor's own system gets the solid button and the long label, the others stay outlined.
    const highlighted = detectVisitorOS();
    let size = '';
    const heroLabels = { windows: 'Windows', linux: 'Linux', macos: 'Mac (beta)' };
    for (const [os, label] of Object.entries(heroLabels)) {
      const btn = document.getElementById(`hero-download-${os}`);
      if (!btn) continue;
      // Assets are sorted by priority, so the first match is the recommended file.
      const asset = latest ? latest.assets.find((a) => a.os === os) : null;
      btn.href = asset ? asset.url : RELEASES_PAGE_URL;
      btn.classList.toggle('btn-line', os !== highlighted);
      btn.textContent = os === highlighted ? `Download for ${label}` : label;
      btn.setAttribute('aria-label', `Download for ${label}`);
      if (asset && os === highlighted) size = formatBytes(asset.size);
    }

    if (!latest) {
      if (syncStatus) syncStatus.textContent = 'Pick your system.';
      return;
    }
    if (syncStatus) {
      syncStatus.textContent = `The latest version is ${versionOf(latest)}, from ${formatDate(latest.publishedAt)}.`;
    }
    if (heroMeta) {
      heroMeta.textContent = `Version ${versionOf(latest)}${size ? `, ${size}` : ''}.`;
    }
  }

  function renderBuildFromSource(container, introText) {
    container.appendChild(el('p', '', introText));
    const pre = el('pre', 'build');
    pre.textContent =
      'git clone https://github.com/praisesora/inkstudio.git\n' +
      'cd inkstudio\n' +
      'npm install\n' +
      'npm run tauri build';
    container.appendChild(pre);
    container.appendChild(el('p', 'small', 'You’ll need Node.js 22, Rust and the Tauri prerequisites.'));
  }

  function renderMacNotes(container) {
    const notes = el('div', 'mac-notes');
    notes.appendChild(el('h3', '', 'Opening it the first time'));
    notes.appendChild(
      el(
        'p',
        '',
        'The Mac version is a beta and Apple hasn’t notarized it yet, so macOS blocks it at first. Drag Ink Studio into Applications, then run this once in Terminal:'
      )
    );
    const pre = el('pre', 'build');
    pre.textContent = 'xattr -cr "/Applications/Ink Studio.app"';
    notes.appendChild(pre);
    notes.appendChild(
      el('p', 'small', 'Intel Macs aren’t supported. To update, download the new version from here.')
    );
    container.appendChild(notes);
  }

  function renderDownloadTab(osKey) {
    releaseState.activeOs = osKey;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const active = btn.dataset.os === osKey;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });

    const container = document.getElementById('download-content');
    if (!container) return;
    container.textContent = '';

    const latest = getLatestStable();
    if (!latest) {
      container.appendChild(el('p', '', 'Couldn’t load the files right now. You can get them from GitHub:'));
      const link = el('a', 'btn', 'Open the download page');
      link.href = `${RELEASES_PAGE_URL}/latest`;
      link.style.marginTop = '16px';
      container.appendChild(link);
      return;
    }

    const matching = latest.assets.filter((a) => a.os === osKey);
    if (matching.length === 0) {
      const osLabel = osKey === 'macos' ? 'Mac' : osKey === 'linux' ? 'Linux' : 'Windows';
      renderBuildFromSource(
        container,
        `There’s no ready ${osLabel} version in ${versionOf(latest)}. If you’re comfortable with a terminal, you can build it yourself:`
      );
      return;
    }

    for (const asset of matching) {
      const row = el('div', 'file');
      const text = el('div', 'file-text');
      text.appendChild(el('span', 'file-name', asset.label));
      text.appendChild(el('span', '', asset.badge));
      row.appendChild(text);
      if (asset.size) row.appendChild(el('span', 'file-size', formatBytes(asset.size)));

      const btn = el('a', `btn${asset.recommended ? '' : ' btn-line'}`, 'Download');
      btn.href = asset.url;
      btn.title = asset.name;
      btn.setAttribute('aria-label', `Download ${asset.label}`);
      row.appendChild(btn);
      container.appendChild(row);
    }
    if (osKey === 'macos') renderMacNotes(container);
  }

  function appendInlineFormattedText(parent, text) {
    const tokens = String(text || '').split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
    for (const token of tokens) {
      if (!token) continue;
      if (token.length >= 2 && token.startsWith('`') && token.endsWith('`')) {
        parent.appendChild(el('code', 'release-notes-code', token.slice(1, -1)));
      } else if (token.length >= 4 && token.startsWith('**') && token.endsWith('**')) {
        parent.appendChild(el('strong', 'release-notes-strong', token.slice(2, -2)));
      } else {
        parent.appendChild(document.createTextNode(token));
      }
    }
  }

  function renderReleaseNotesBody(body) {
    const container = el('div', 'release-notes');
    const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
    let currentSection = null;
    let currentList = null;

    function ensureSection() {
      if (!currentSection) {
        currentSection = el('div', 'release-notes-section');
        container.appendChild(currentSection);
      }
      return currentSection;
    }

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        currentList = null;
        continue;
      }

      const headingMatch = /^#{2,4}\s+(.+)$/.exec(trimmed);
      if (headingMatch) {
        const title = headingMatch[1].trim();
        currentSection = el('div', 'release-notes-section');
        currentSection.appendChild(
          el('div', 'release-notes-heading', title)
        );
        container.appendChild(currentSection);
        currentList = null;
        continue;
      }

      const bulletMatch = /^[-*]\s+(.+)$/.exec(trimmed);
      if (bulletMatch) {
        const sec = ensureSection();
        if (!currentList) {
          currentList = el('ul', 'release-notes-list');
          sec.appendChild(currentList);
        }
        const li = el('li', '');
        appendInlineFormattedText(li, bulletMatch[1].trim());
        currentList.appendChild(li);
        continue;
      }

      currentList = null;
      const p = el('p', 'release-notes-para');
      appendInlineFormattedText(p, trimmed);
      ensureSection().appendChild(p);
    }

    return container;
  }

  function renderReleaseHistory() {
    const host = document.getElementById('release-history');
    if (!host || releaseState.releases.length === 0) return;
    host.textContent = '';

    for (const rel of releaseState.releases.slice(0, 5)) {
      const item = el('details', 'release');
      const summary = el('summary', '', `Version ${versionOf(rel)}`);
      summary.appendChild(el('span', '', formatDate(rel.publishedAt)));
      item.appendChild(summary);

      const notes = renderReleaseNotesBody(rel.body);
      const link = el('a', '', 'This version on GitHub');
      link.href = rel.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      const p = el('p', '');
      p.style.marginTop = '16px';
      p.appendChild(link);
      notes.appendChild(p);
      item.appendChild(notes);
      host.appendChild(item);
    }
  }

  async function initReleases() {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => renderDownloadTab(btn.dataset.os));
    });

    const snapshot = await loadSnapshot();
    if (snapshot && snapshot.releases.length > 0) {
      releaseState.releases = snapshot.releases;
      releaseState.source = 'snapshot';
      renderHeaderAndHero();
      renderDownloadTab(releaseState.activeOs);
      renderReleaseHistory();
    }

    const snapshotAgeMs =
      snapshot && snapshot.generatedAt
        ? Date.now() - new Date(snapshot.generatedAt).getTime()
        : Infinity;

    if (!snapshot || snapshot.releases.length === 0 || snapshotAgeMs > 5 * 60 * 1000) {
      const live = await loadLiveReleases();
      if (live && live.length > 0) {
        releaseState.releases = live;
        releaseState.source = 'api';
      }
      renderHeaderAndHero();
      renderDownloadTab(releaseState.activeOs);
      renderReleaseHistory();
    }
  }

  /* --------------------------------------------------------------------------
   * Layout switcher & full size pictures
   * -------------------------------------------------------------------------- */
  function initGalleryAndLightbox() {
    const dialog = document.getElementById('art-lightbox');
    const lightboxImg = document.getElementById('lightbox-img');
    const lightboxCaption = document.getElementById('lightbox-caption');
    const lightboxClose = document.getElementById('lightbox-close');

    function openLightbox(src, alt, caption) {
      if (!dialog || !lightboxImg || !src) return;
      lightboxImg.src = src;
      lightboxImg.alt = alt || caption || '';
      if (lightboxCaption) lightboxCaption.textContent = caption || alt || '';
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
    }

    function closeLightbox() {
      if (!dialog) return;
      if (typeof dialog.close === 'function' && dialog.open) {
        dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
    }

    if (lightboxClose) {
      lightboxClose.addEventListener('click', closeLightbox);
    }

    if (dialog) {
      dialog.addEventListener('click', (e) => {
        if (e.target === dialog) closeLightbox();
      });
    }

    // Main Workspace Tour Switcher
    const tourImg = document.getElementById('tour-img');
    const tourCaption = document.getElementById('tour-caption');
    const tourZoomBtn = document.getElementById('tour-zoom-btn');
    const tourTabs = document.querySelectorAll('.tour-tab');

    tourTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const src = tab.dataset.src;
        const alt = tab.dataset.alt || '';
        const caption = tab.dataset.caption || '';
        if (tourImg && src) {
          tourImg.src = src;
          tourImg.alt = alt;
        }
        if (tourCaption) tourCaption.textContent = caption;
        tourTabs.forEach((t) => {
          const active = t === tab;
          t.classList.toggle('active', active);
          t.setAttribute('aria-selected', String(active));
        });
      });
    });

    if (tourZoomBtn && tourImg) {
      tourZoomBtn.addEventListener('click', () => {
        openLightbox(
          tourImg.getAttribute('src'),
          tourImg.alt,
          tourCaption ? tourCaption.textContent : tourImg.alt
        );
      });
    }

    // Any zoomable gallery or feature frame
    document.querySelectorAll('[data-lightbox-src]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const img = btn.querySelector('img');
        openLightbox(
          btn.dataset.lightboxSrc,
          img ? img.alt : '',
          btn.dataset.lightboxCaption || (img ? img.alt : '')
        );
      });
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    initGalleryAndLightbox();
    void initReleases();
  });
})();
