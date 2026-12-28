package dashboard

import "embed"

// FS contains the shared Relay dashboard served by both backends.
//
//go:embed index.html app.js styles.css
var FS embed.FS
