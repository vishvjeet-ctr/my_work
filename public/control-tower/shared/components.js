import { esc } from './api.js';

export function statusPill(status) {
  const s = String(status || 'unknown').toUpperCase();
  let cls = 'badge-neutral';
  if (['COMPLETED', 'OPERATIONAL', 'CONNECTED', 'ONLINE', 'APPROVED', 'APPROVED_READY_FOR_MANUAL_PUBLISH'].includes(s)) {
    cls = 'badge-ok';
  } else if (['RUNNING', 'LIVE', 'ACTIVE', 'RETRYING', 'QUEUED', 'AWAITING_APPROVAL', 'WAITING_FOR_APPROVAL', 'PARTIALLY_APPROVED'].includes(s)) {
    cls = 'badge-info';
  } else if (['PAUSED', 'WAITING', 'STALE', 'NOT_CONFIGURED', 'REVISION_REQUESTED', 'REGENERATION_REQUIRED', 'DEGRADED'].includes(s)) {
    cls = 'badge-warn';
  } else if (['FAILED', 'ERROR', 'DEAD_LETTER', 'FATAL', 'REJECTED', 'BLOCKED', 'EMERGENCY_STOPPED', 'OFFLINE', 'DELIVERY_FAILED'].includes(s)) {
    cls = 'badge-err';
  }
  return `<span class="badge ${cls}">${esc(status || 'Not reported')}</span>`;
}

/**
 * Opens an accessible native <dialog> confirmation prompt with Cancel autofocused on destructive actions.
 */
export function confirmActionDialog({ title, message, confirmLabel = 'Confirm', danger = false, inputLabel = null, inputPlaceholder = '' }) {
  return new Promise((resolve) => {
    const dialog = document.getElementById('ct-confirm-dialog');
    if (!dialog) {
      resolve({ confirmed: false, inputValue: '' });
      return;
    }

    const titleEl = dialog.querySelector('#ct-dialog-title');
    const msgEl = dialog.querySelector('#ct-dialog-message');
    const inputWrap = dialog.querySelector('#ct-dialog-input-wrap');
    const inputLabelEl = dialog.querySelector('#ct-dialog-input-label');
    const inputEl = dialog.querySelector('#ct-dialog-input');
    const confirmBtn = dialog.querySelector('#ct-dialog-confirm-btn');
    const cancelBtn = dialog.querySelector('#ct-dialog-cancel-btn');

    titleEl.textContent = title;
    msgEl.textContent = message;
    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';

    if (inputLabel) {
      inputWrap.hidden = false;
      inputLabelEl.textContent = inputLabel;
      inputEl.value = '';
      inputEl.placeholder = inputPlaceholder;
    } else {
      inputWrap.hidden = true;
      inputEl.value = '';
    }

    const onClose = () => {
      const val = dialog.returnValue;
      dialog.returnValue = '';
      dialog.removeEventListener('close', onClose);
      resolve({ confirmed: val === 'confirm', inputValue: inputEl.value.trim() });
    };

    dialog.addEventListener('close', onClose);
    dialog.showModal();
    if (danger) cancelBtn.focus();
    else if (inputLabel) inputEl.focus();
    else confirmBtn.focus();
  });
}
