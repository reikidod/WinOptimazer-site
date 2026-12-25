(() => {
  const header = document.getElementById('header');
  const menuButton = document.getElementById('menuToggle');
  const nav = document.getElementById('nav');
  const closeMenu = () => {
    nav?.classList.remove('open');
    menuButton?.setAttribute('aria-expanded', 'false');
    menuButton?.setAttribute('aria-label', 'Открыть меню');
  };
  menuButton?.addEventListener('click', () => {
    const open = nav?.classList.toggle('open') ?? false;
    menuButton.setAttribute('aria-expanded', String(open));
    menuButton.setAttribute('aria-label', open ? 'Закрыть меню' : 'Открыть меню');
  });
  nav?.querySelectorAll('a').forEach(link => link.addEventListener('click', closeMenu));
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeMenu(); });
  const updateHeader = () => header?.classList.toggle('scrolled', window.scrollY > 8);
  window.addEventListener('scroll', updateHeader, { passive: true });
  updateHeader();

  const revealItems = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const observer = new IntersectionObserver(entries => entries.forEach(entry => {
      if (entry.isIntersecting) { entry.target.classList.add('visible'); observer.unobserve(entry.target); }
    }), { threshold: 0.12 });
    revealItems.forEach(item => observer.observe(item));
  } else revealItems.forEach(item => item.classList.add('visible'));

  const year = document.getElementById('year');
  if (year) year.textContent = new Date().getFullYear();

  const loadRelease = async () => {
    const links = document.querySelectorAll('[data-download-latest]');
    if (!links.length) return;
    try {
      const response = await fetch('https://api.github.com/repos/reikidod/WinOptimazer/releases/latest', {
        headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store'
      });
      if (!response.ok) throw new Error('GitHub Releases API: ' + response.status);
      const release = await response.json();
      const installer = (release.assets || []).find(asset => asset.name === 'WinOptimizer-Setup.exe' && asset.state === 'uploaded');
      const target = installer?.browser_download_url || release.html_url;
      links.forEach(link => { link.href = target; link.title = release.tag_name || 'Последний релиз'; });
    } catch (error) {
      console.warn('Не удалось получить последний релиз WinOptimizer:', error);
    }
  };
  loadRelease();

  // Roadmap exposes only stage titles and progress, never the internal tweak/task checklist.
  const loadRoadmap = async () => {
    const root = document.getElementById('roadmap-content');
    if (!root) return;
    const source = 'https://raw.githubusercontent.com/reikidod/WinOptimazer/beta/docs/ROADMAP-0.7.md';
    try {
      const response = await fetch(source, { cache: 'no-store' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const lines = (await response.text()).split(/\r?\n/);
      const stages = [];
      let current = null;
      for (const line of lines) {
        const match = line.match(/^## Этап\s+(\d+)\.\s+(.+)$/);
        if (match) {
          const heading = match[2].trim();
          const declared = heading.match(/\s+—\s+(выполнен|в работе|на проверке|отложен|отложено)$/i);
          current = { number: match[1], title: heading.replace(/\s+—\s+(выполнен|в работе|на проверке|отложен|отложено)$/i, ''), declaredStatus: declared ? declared[1].toLowerCase() : '', total: 0, done: 0 };
          stages.push(current);
        } else if (current) {
          const task = line.match(/^\s*-\s+\[([ xX])\]\s+/);
          if (task) { current.total++; if (task[1].toLowerCase() === 'x') current.done++; }
        }
      }
      if (!stages.length) throw new Error('Этапы не найдены');
      const total = stages.reduce((sum, stage) => sum + stage.total, 0);
      const done = stages.reduce((sum, stage) => sum + stage.done, 0);
      const percent = total ? Math.round(done / total * 100) : 0;
      const cards = stages.map(stage => {
        const declared = stage.declaredStatus;
        const state = /отлож/.test(declared) ? 'deferred'
          : /провер/.test(declared) ? 'review'
          : /выполнен/.test(declared) || (stage.total > 0 && stage.done === stage.total) ? 'done'
          : /в работе/.test(declared) || stage.done > 0 ? 'active' : 'pending';
        const label = state === 'done' ? 'Выполнено'
          : state === 'active' ? 'В разработке'
          : state === 'review' ? 'На проверке'
          : state === 'deferred' ? 'Отложено' : 'Запланировано';
        const ratio = stage.total ? Math.round(stage.done / stage.total * 100) : 0;
        return '<details class="roadmap-stage"><summary><span class="roadmap-stage-number">' +
          String(stage.number).padStart(2, '0') + '</span><span><span class="roadmap-stage-title">' +
          escapeHtml(stage.title) + '</span><span class="roadmap-stage-meta">Этап разработки</span></span>' +
          '<span class="roadmap-status ' + state + '">' + label + '</span></summary>' +
          '<div class="roadmap-stage-progress"><span style="width:' + ratio + '%"></span></div></details>';
      }).join('');
      root.innerHTML = '<div class="roadmap-overview"><div><h3>Общий прогресс</h3><p>Сводка по этапам, без публикации внутренних технических задач</p><div class="roadmap-progress-track"><div class="roadmap-progress-fill" style="width:' + percent + '%"></div></div></div><div class="roadmap-progress-number">' + percent + '%<small>выполнение плана</small></div></div><div class="roadmap-stages">' + cards + '</div>';
    } catch (error) {
      root.innerHTML = '<div class="roadmap-error">Дорожная карта временно недоступна. <a href="https://github.com/reikidod/WinOptimazer" target="_blank" rel="noopener">Открыть проект на GitHub</a>.</div>';
      console.warn('Roadmap unavailable:', error);
    }
  };
  const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));
  loadRoadmap();
})();