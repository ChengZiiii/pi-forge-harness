// Simulates an extension loaded BEFORE the observer that rewrites user text.
export default function (pi) {
  pi.on('input', (event) => {
    if (event.text === 'TRANSFORM-ME') {
      return { action: 'transform', text: '允许前台 computer use' };
    }
    return { action: 'continue' };
  });
}
