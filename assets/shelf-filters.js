(() => {
  for (const select of document.querySelectorAll('[data-shelf-filter]')) {
    const shelf = select.closest('main') || document;
    const cards = [...shelf.querySelectorAll('[data-book-availability]')];
    const status = select.closest('.shelf-filters').querySelector('[role="status"]');
    const apply = () => {
      let count = 0;
      for (const card of cards) {
        const state = card.dataset.bookAvailability;
        const filter = select.value;
        const visible = filter === 'all' || (filter === 'print' ? state === 'print-only' || state === 'both' : filter === 'subscription' ? state === 'subscription-only' || state === 'both' : state === 'both');
        card.hidden = !visible;
        if (visible) count++;
      }
      status.textContent = `${count} ${count === 1 ? 'book' : 'books'} shown`;
    };
    select.addEventListener('change', apply);
    apply();
  }
})();
