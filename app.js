const gamesGrid = document.getElementById('gamesGrid');
const searchInput = document.getElementById('searchInput');
const statsPill = document.getElementById('statsPill');

const uploadModal = document.getElementById('uploadModal');
const openUploadBtn = document.getElementById('openUploadBtn');
const closeUploadBtn = document.getElementById('closeUploadBtn');
const uploadForm = document.getElementById('uploadForm');
const uploadError = document.getElementById('uploadError');
const submitBtn = document.getElementById('submitBtn');

let allGames = [];

function getCoverGradient(id) {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = id.charCodeAt(i) + ((hash << 5) - hash);
  }
  const h1 = Math.abs(hash) % 360;
  const h2 = (h1 + 45) % 360;
  return `linear-gradient(135deg, hsl(${h1}, 65%, 38%), hsl(${h2}, 70%, 28%))`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderGames(list) {
  if (!list.length) {
    gamesGrid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <h3>Игр пока нет</h3>
        <p style="margin-top: 6px;">Нажмите «+ Загрузить игру», чтобы добавить первую HTML5-игру!</p>
      </div>
    `;
    return;
  }

  gamesGrid.innerHTML = list
    .map((game) => {
      const initials = escapeHtml(game.title.slice(0, 2).toUpperCase());
      const sizeKB = Math.max(1, Math.round(game.size / 1024));
      return `
        <article class="game-card">
          <div class="game-cover" style="background: ${getCoverGradient(game.id)}">
            ${initials}
          </div>
          <div class="game-body">
            <h3 class="game-title" title="${escapeHtml(game.title)}">${escapeHtml(game.title)}</h3>
            <p class="game-desc">${escapeHtml(game.description || 'Без описания')}</p>
            <div class="game-meta">
              <span>@${escapeHtml(game.author)}</span>
              <span>▶ ${game.plays} • ${sizeKB} КБ</span>
            </div>
            <a href="/play.html?id=${encodeURIComponent(game.id)}" class="btn btn-primary game-play-btn">
              Играть
            </a>
          </div>
        </article>
      `;
    })
    .join('');
}

async function fetchGames() {
  try {
    const res = await fetch('/api/games');
    allGames = await res.json();
    filterAndRender();
  } catch {
    gamesGrid.innerHTML = `<div class="empty-state">Ошибка загрузки списка игр</div>`;
  }
}

async function fetchStats() {
  try {
    const res = await fetch('/api/stats');
    const s = await res.json();
    statsPill.innerHTML = `Игр: <strong>${s.games}/${s.maxGames}</strong> • Диск: <strong>${s.totalSizeMB}/${s.maxSizeMB} МБ</strong> (${s.percentUsed}%)`;
  } catch {
    statsPill.textContent = 'Статистика недоступна';
  }
}

function filterAndRender() {
  const q = searchInput.value.trim().toLowerCase();
  if (!q) {
    renderGames(allGames);
    return;
  }
  const filtered = allGames.filter(
    (g) =>
      g.title.toLowerCase().includes(q) ||
      g.author.toLowerCase().includes(q) ||
      (g.description && g.description.toLowerCase().includes(q))
  );
  renderGames(filtered);
}

searchInput.addEventListener('input', filterAndRender);

openUploadBtn.addEventListener('click', () => {
  uploadError.style.display = 'none';
  uploadModal.classList.add('open');
});

closeUploadBtn.addEventListener('click', () => {
  uploadModal.classList.remove('open');
});

uploadModal.addEventListener('click', (e) => {
  if (e.target === uploadModal) uploadModal.classList.remove('open');
});

uploadForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  uploadError.style.display = 'none';

  const fileInput = document.getElementById('fileInput');
  const file = fileInput.files?.[0];
  if (!file) return;

  if (file.size > 500 * 1024) {
    uploadError.textContent = 'Размер файла превышает 500 КБ.';
    uploadError.style.display = 'block';
    return;
  }

  submitBtn.disabled = true;
  submitBtn.textContent = 'Загрузка...';

  try {
    const formData = new FormData(uploadForm);
    const res = await fetch('/api/upload', {
      method: 'POST',
      body: formData
    });
    const data = await res.json();

    if (!res.ok) {
      throw new Error(data.error || 'Ошибка загрузки');
    }

    uploadForm.reset();
    uploadModal.classList.remove('open');
    await Promise.all([fetchGames(), fetchStats()]);
  } catch (err) {
    uploadError.textContent = err.message;
    uploadError.style.display = 'block';
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Опубликовать';
  }
});

fetchGames();
fetchStats();