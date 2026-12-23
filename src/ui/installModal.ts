/**
 * Device-aware Install / Add to Home Screen guide modal.
 * Used when the browser does not expose `beforeinstallprompt` (iPhone/iPad Safari,
 * Firefox, or in-app browsers like WhatsApp, Instagram, and Telegram).
 */

let activeCloseInstallModal: (() => void) | null = null;

export type InstallPlatformId = 'ios-safari' | 'android' | 'desktop' | 'in-app';

export interface PlatformInstallCard {
  id: InstallPlatformId;
  badge: string;
  title: string;
  subtitle: string;
  steps: string[];
  note?: string;
}

interface InstallGuide {
  badge: string;
  title: string;
  subtitle: string;
  steps: string[];
  note?: string;
}

const FALLBACK_APP_URL = 'https://tzh-web.github.io/file-converter/';

export function getCleanAppUrl(): string {
  if (typeof window === 'undefined') return FALLBACK_APP_URL;
  const { origin, pathname } = window.location;
  if (!origin || origin === 'null') return FALLBACK_APP_URL;
  return `${origin}${pathname}`;
}

export function detectInstallPlatform(): InstallPlatformId {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const isInApp =
    /FBAN|FBAV|Instagram|Line\/|WhatsApp|Telegram|TikTok|Snapchat|MicroMessenger/i.test(ua);
  if (isInApp) return 'in-app';

  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (typeof navigator !== 'undefined' &&
      navigator.platform === 'MacIntel' &&
      navigator.maxTouchPoints > 1);
  if (isIos) return 'ios-safari';

  if (/Android/i.test(ua)) return 'android';
  return 'desktop';
}

export function getPlatformInstallCards(): PlatformInstallCard[] {
  return [
    {
      id: 'ios-safari',
      badge: 'iPhone / iPad · Safari',
      title: 'Add to Home Screen in Safari',
      subtitle: 'Opens full-screen and works offline like a native app.',
      steps: [
        'Tap the Share button (square with up arrow ↑) in Safari.',
        'Scroll down and tap “Add to Home Screen”.',
        'Tap “Add” in the top-right corner.',
      ],
      note: 'Apple only allows installing web apps from Safari. If you opened this link in Chrome or another iOS browser, copy the link and open it in Safari.',
    },
    {
      id: 'android',
      badge: 'Android · Chrome / Edge',
      title: 'Install directly from your browser',
      subtitle: 'No Play Store needed — installs locally and works offline.',
      steps: [
        'Tap the ⋮ menu button in the top-right corner of Chrome or Edge.',
        'Tap “Install app” or “Add to Home screen”.',
        'Confirm “Install” to add PixelForge to your home screen.',
      ],
      note: 'If you don’t see “Install app”, make sure you opened PixelForge in Chrome or Edge.',
    },
    {
      id: 'desktop',
      badge: 'Desktop · Chrome / Edge / Safari',
      title: 'Run in a standalone desktop window',
      subtitle: 'Keeps working offline with zero server uploads.',
      steps: [
        'In Chrome, Edge, or Brave, click the Install icon on the right side of the address bar.',
        'Or open the browser menu (⋮) → “Cast, save, and share” / “Apps” → “Install PixelForge”.',
        'In Safari on Mac, click File → “Add to Dock…”.',
      ],
    },
    {
      id: 'in-app',
      badge: 'In-App Browsers',
      title: 'WhatsApp, Instagram, Telegram & TikTok',
      subtitle: 'Built-in app browsers hide the install option.',
      steps: [
        'Tap “Copy Link” above (or tap the ⋯ / Share menu at the top right).',
        'Open Safari (iPhone/iPad) or Chrome / Edge (Android) and paste the link.',
        'Use Share → “Add to Home Screen” (Safari) or ⋮ → “Install app” (Chrome/Edge).',
      ],
    },
  ];
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand fallback
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const input = document.createElement('input');
    input.value = text;
    input.setAttribute('readonly', '');
    input.style.position = 'fixed';
    input.style.opacity = '0';
    document.body.appendChild(input);
    input.select();
    const ok = document.execCommand('copy');
    input.remove();
    return ok;
  } catch {
    return false;
  }
}

function detectInstallGuide(): InstallGuide {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (typeof navigator !== 'undefined' &&
      navigator.platform === 'MacIntel' &&
      navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isInApp = /FBAN|FBAV|Instagram|Line\/|WhatsApp|Telegram|TikTok|Snapchat|MicroMessenger/i.test(
    ua,
  );
  const isIosSafari = isIos && /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);

  if (isInApp) {
    return {
      badge: 'In-App Browser',
      title: 'Open in your main browser to install',
      subtitle:
        'WhatsApp, Instagram, and Telegram hide the install option inside their built-in browser.',
      steps: [
        'Copy the link below (or tap the ⋯ / Share menu at the top right).',
        isIos
          ? 'Open Safari and paste the link.'
          : 'Open Chrome or Edge and paste the link.',
        isIos
          ? 'Tap Share → Add to Home Screen → Add.'
          : 'Tap Install App (or ⋮ menu → Install app).',
      ],
    };
  }

  if (isIosSafari) {
    return {
      badge: 'iPhone / iPad · Safari',
      title: 'Add PixelForge to your Home Screen',
      subtitle: 'Once added, it opens full-screen and works offline like a regular app.',
      steps: [
        'Tap the Share button (square with the up arrow ↑) in Safari.',
        'Scroll down and tap “Add to Home Screen”.',
        'Tap “Add” in the top-right corner.',
      ],
    };
  }

  if (isIos) {
    return {
      badge: 'iPhone / iPad',
      title: 'Open in Safari to install',
      subtitle: 'Apple only allows adding web apps to your Home Screen from Safari.',
      steps: [
        'Tap “Copy Link” below.',
        'Open Safari and paste the link.',
        'Tap Share (↑) → “Add to Home Screen” → “Add”.',
      ],
    };
  }

  if (isAndroid) {
    return {
      badge: 'Android',
      title: 'Install PixelForge on your phone',
      subtitle: 'No Play Store needed — installs directly from your browser and works offline.',
      steps: [
        'Tap the ⋮ menu button in the top-right corner of Chrome or Edge.',
        'Tap “Install app” or “Add to Home screen”.',
        'Confirm “Install” to add the icon to your home screen.',
      ],
      note: 'If you don’t see “Install app”, make sure you opened the link in Chrome or Edge.',
    };
  }

  return {
    badge: 'Desktop Browser',
    title: 'Install PixelForge as a desktop app',
    subtitle: 'Runs in its own window and keeps working offline with zero server uploads.',
    steps: [
      'In Chrome, Edge, or Brave, click the Install icon on the right side of the address bar.',
      'Or open the browser menu (⋮) → “Cast, save, and share” / “Apps” → “Install PixelForge”.',
      'In Safari on Mac, click File → “Add to Dock…”.',
    ],
  };
}

export function isAppInstalledStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  const displayStandalone =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  const iosStandalone =
    typeof navigator !== 'undefined' &&
    Boolean((navigator as Navigator & { standalone?: boolean }).standalone);
  return displayStandalone || iosStandalone;
}

export function openInstallModal(onCopied?: () => void): void {
  if (activeCloseInstallModal) {
    activeCloseInstallModal();
    activeCloseInstallModal = null;
  }

  const guide = detectInstallGuide();
  const appUrl = getCleanAppUrl();
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';

  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.id = 'install-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-labelledby', 'install-modal-title');

  const card = document.createElement('div');
  card.className = 'modal-card';
  card.style.width = 'min(480px, 100%)';

  const head = document.createElement('div');
  head.className = 'modal-head';

  const titleWrap = document.createElement('div');
  titleWrap.style.display = 'flex';
  titleWrap.style.flexDirection = 'column';
  titleWrap.style.gap = '4px';

  const badge = document.createElement('span');
  badge.className = 'badge mono';
  badge.style.alignSelf = 'flex-start';
  badge.textContent = guide.badge;

  const title = document.createElement('h2');
  title.className = 'modal-title';
  title.id = 'install-modal-title';
  title.textContent = guide.title;

  titleWrap.append(badge, title);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'install-close-btn';
  closeBtn.className = 'btn btn-ghost btn-sm';
  closeBtn.setAttribute('aria-label', 'Close install guide');
  closeBtn.textContent = 'Close';

  head.append(titleWrap, closeBtn);

  const body = document.createElement('div');
  body.style.padding = '18px 20px';
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '14px';

  const subtitle = document.createElement('p');
  subtitle.style.margin = '0';
  subtitle.style.fontSize = '13px';
  subtitle.style.color = 'var(--text-secondary)';
  subtitle.textContent = guide.subtitle;

  const list = document.createElement('ol');
  list.style.margin = '0';
  list.style.paddingLeft = '20px';
  list.style.display = 'flex';
  list.style.flexDirection = 'column';
  list.style.gap = '10px';
  list.style.fontSize = '13.5px';
  list.style.color = 'var(--text-primary)';

  for (const step of guide.steps) {
    const li = document.createElement('li');
    li.style.lineHeight = '1.45';
    li.textContent = step;
    list.appendChild(li);
  }

  body.append(subtitle, list);

  if (guide.note) {
    const note = document.createElement('p');
    note.style.margin = '0';
    note.style.padding = '10px 12px';
    note.style.borderRadius = '8px';
    note.style.background = 'var(--bg-subtle)';
    note.style.border = '1px solid var(--border-subtle)';
    note.style.fontSize = '12px';
    note.style.color = 'var(--text-secondary)';
    note.textContent = guide.note;
    body.appendChild(note);
  }

  const foot = document.createElement('div');
  foot.className = 'modal-foot';

  const urlText = document.createElement('span');
  urlText.className = 'mono';
  urlText.style.fontSize = '11.5px';
  urlText.style.color = 'var(--text-muted)';
  urlText.style.overflow = 'hidden';
  urlText.style.textOverflow = 'ellipsis';
  urlText.style.whiteSpace = 'nowrap';
  urlText.style.maxWidth = '260px';
  urlText.textContent = appUrl;

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.id = 'install-copy-link-btn';
  copyBtn.className = 'btn btn-primary btn-sm';
  copyBtn.textContent = 'Copy Link';

  copyBtn.addEventListener('click', async () => {
    const copied = await copyTextToClipboard(appUrl);
    if (copied) {
      copyBtn.textContent = 'Copied!';
      onCopied?.();
      window.setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = 'Copy Link';
      }, 2000);
    }
  });

  foot.append(urlText, copyBtn);
  card.append(head, body, foot);
  backdrop.appendChild(card);

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      close();
    }
  };

  const close = (): void => {
    window.removeEventListener('keydown', onKeyDown);
    backdrop.remove();
    document.body.style.overflow = prevOverflow;
    if (activeCloseInstallModal === close) {
      activeCloseInstallModal = null;
    }
  };

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) close();
  });
  window.addEventListener('keydown', onKeyDown);

  document.body.appendChild(backdrop);
  activeCloseInstallModal = close;
  closeBtn.focus();
}
