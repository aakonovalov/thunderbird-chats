const picker = document.getElementById('scale');
const key = 'thunderbird-chats-scale';
const valid = new Set(['small', 'normal', 'large']);

function apply(value) {
  picker.value = valid.has(value) ? value : 'normal';
  document.documentElement.dataset.scale = picker.value;
}

try {
  apply(localStorage.getItem(key));
} catch {
  apply('normal');
}

picker.addEventListener('change', () => {
  apply(picker.value);
  try {
    localStorage.setItem(key, picker.value);
  } catch {
    // The selection still applies to this tab if local preferences are unavailable.
  }
});

const settings = document.getElementById('chat-settings');
document.addEventListener('pointerdown', event => {
  if (settings.open && !settings.contains(event.target)) settings.open = false;
});
settings.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !settings.open) return;
  event.preventDefault();
  settings.open = false;
  settings.querySelector('summary').focus();
});
