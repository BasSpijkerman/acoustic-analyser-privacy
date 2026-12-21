// The contact form writes an email in the visitor's own email app: no server, nothing sent from here.
(function () {
  var form = document.getElementById('contact');
  if (!form) return;
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var f = form.elements;
    var name = f.name.value.trim(), message = f.message.value.trim();
    f.name.classList.toggle('missing', !name);
    f.message.classList.toggle('missing', !message);
    if (!name || !message) { (name ? f.message : f.name).focus(); return; }
    var org = f.org.value.trim();
    var kind = f.kind.value;
    var subject = 'Resonote: ' + kind.charAt(0).toUpperCase() + kind.slice(1) + (org ? ' (' + org + ')' : '');
    var body = message + '\n\n' + name + (org ? '\n' + org : '');
    location.href = 'mailto:resonote@proton.me?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  });
})();
