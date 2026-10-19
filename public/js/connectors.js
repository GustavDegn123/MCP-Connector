// Fælles visning af systemer: navn, logo og forbindelses-URL. Bruges af chat, indstillinger, velkomstguide og MCP-siderne.
// Nøglerne er de samme som tool-grupperne på serveren (kilde-badges) og de personlige connectors (onboarding).
const CONNECTOR_META = {
  outlook: { name: "Microsoft 365", services: "Outlook-mail, kalender, OneDrive, kontakter og opgaver", connectUrl: "/auth/microsoft/connect" },
  google: { name: "Google Workspace", services: "Gmail, kalender, Drive, kontakter og opgaver", connectUrl: "/auth/google/login" },
  slack: { name: "Slack", services: "Kanaler, søgning og beskeder", connectUrl: "/auth/slack/login" },
  github: { name: "GitHub", services: "Repositories, issues, pull requests og kodesøgning", connectUrl: "/auth/github/login" },
  economic: { name: "e-conomic", services: "Kunder, fakturaer og varer", connectUrl: "/auth/economic/login" },
  dinero: { name: "Dinero", services: "Fakturaer, kontakter, produkter og saldobalance", connectUrl: "/auth/dinero/login" },
  resights: { name: "Resights", services: "Ejendomme, ejere, handler, tinglysning og CVR", connectUrl: "/auth/resights/login" },
  sql: { name: "SQL Server" },
  portfolio: { name: "Porteføljedata" },
  web: { name: "Web" },
  iot: { name: "Sensordata" },
  files: { name: "Uploadet fil" },
  "cross-system": { name: "Søgning på tværs" },
};

// Logoer som inline SVG (konstanter i denne fil, aldrig brugerdata). Samme logo for samme connector overalt.
// Microsoft, Google, Slack, GitHub: officielle mærker (Slack/GitHub-stier fra simple-icons, CC0; Google i sine fire farver).
// e-conomic, Dinero, Resights: mærket fra deres egne officielle logo-filer
// (e-conomic.dk/themes/custom/economic/logo-20240202.svg, developer.dinero.dk/static/favicon.svg, resights.dk/wp-content/uploads/2022/06/Vector.svg).
// GitHub og de generiske ikoner bruger currentColor, så de kan ses i både lyst og mørkt tema.
const CONNECTOR_ICONS = {
  outlook:
    '<svg viewBox="0 0 24 24"><path fill="#F25022" d="M1 1h10.5v10.5H1z"/><path fill="#7FBA00" d="M12.5 1H23v10.5H12.5z"/><path fill="#00A4EF" d="M1 12.5h10.5V23H1z"/><path fill="#FFB900" d="M12.5 12.5H23V23H12.5z"/></svg>',
  google:
    '<svg viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>',
  slack:
    '<svg viewBox="0 0 24 24"><path fill="#E01E5A" d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313z"/><path fill="#36C5F0" d="M8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312z"/><path fill="#2EB67D" d="M18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312z"/><path fill="#ECB22E" d="M15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/></svg>',
  github:
    '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
  economic:
    '<svg viewBox="-1 -1 83 83"><path fill="#E89C2E" d="m9.29 46.58c-4.21-.84-8.3 1.9-9.14 6.1-.84 4.21 1.9 8.3 6.1 9.14 4.21.84 8.3-1.9 9.14-6.1.84-4.21-1.9-8.3-6.1-9.14Z"/><path fill="#E89C2E" d="m55.01 55.68c-7.01-1.4-13.83 3.16-15.23 10.17-1.39 7.01 3.16 13.83 10.17 15.23 7.01 1.39 13.83-3.16 15.23-10.17 1.4-7.01-3.16-13.83-10.17-15.23Z"/><path fill="#E89C2E" d="m68.67.3c-8.42-1.68-16.6 3.78-18.29 12.2l-1.5 7.62c-1.11 5.62-6.58 9.27-12.2 8.16l-5.08-1.04c-5.59-1.11-9.25-6.55-8.13-12.17l.26-1.27c.96-4.9-2.23-9.69-7.12-10.65-4.92-.98-9.69 2.2-10.67 7.12-.98 4.9 2.23 9.66 7.12 10.65l1.27.26c5.62 1.11 9.27 6.58 8.13 12.17l-.49 2.54c-1.11 5.62 2.54 11.09 8.13 12.2 5.62 1.11 11.09-2.54 12.2-8.16l.49-2.54c1.11-5.6 6.58-9.25 12.17-8.13l7.64 1.53c8.42 1.66 16.6-3.81 18.26-12.23 1.68-8.42-3.78-16.6-12.2-18.26Z"/></svg>',
  dinero:
    '<svg viewBox="0 0 566.9 566.9"><path fill="#035EFC" d="M200.3,304.1l83-143.4,36.8,21.2-82.8,143.1c-6.2,10.8-3.6,22.3,7.8,28.9,11.3,6.5,22.7,3.1,29.2-8.2l71.1-122.9c17.8-30.7,10.1-69.4-22.7-88.3-34.7-20-71.3-3.6-86.3,22.4l-70.7,122.2c-35.3,61-7.2,123,36.8,148.3,37.2,21.5,110.7,20.7,146.5-41.2,0,0,80.3-138.7,81.5-140.8l36.8,21.2-83.2,143.8c-47,81.2-139.2,90.4-202.8,53.7-65-37.5-101.2-121.8-54.3-202.9l72.7-125.6c31.4-54.3,99.4-64.1,144.5-38.1,45.1,26,70.8,89.8,39.1,144.7l-72.7,125.6c-16.5,28.4-55.4,40.8-86.7,22.7-30.9-17.8-42.4-53.9-23.5-86.6h0Z"/></svg>',
  resights:
    '<svg viewBox="-2.5 2 30.6 31.2"><path fill="#1A56FF" d="M0 13.6747L6.36037 17.33V25.3719L12.7938 21.6434V13.6747L6.36037 9.94616L0 13.6747Z"/><path fill="#1A56FF" d="M12.7939 6.21782L19.1543 2.48933L25.5146 6.21782L25.5877 28.8812L19.1543 32.6097V9.87321L12.7939 6.21782Z"/></svg>',
  // SQL Server har intet enkelt officielt mærke, der fungerer i lille størrelse; et neutralt database-ikon bruges.
  sql: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3"/></svg>',
  // Platformens egne kilder (ikke eksterne systemer): neutrale ikoner.
  portfolio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21V5a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v16M14 9h5a1 1 0 0 1 1 1v11M3 21h18M8 8h2M8 12h2M8 16h2"/></svg>',
  web: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  iot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3-8 4 16 3-8h4"/></svg>',
  files: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5"/></svg>',
  "cross-system": '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
};

// Logoet for en connector som element (span med inline SVG). size i px: 14-20 i tekst og badges, 24-32 i kort.
function connectorIcon(key, size = 20) {
  const span = document.createElement("span");
  span.className = "connector-logo";
  span.style.setProperty("--logo-size", `${size}px`);
  span.setAttribute("aria-hidden", "true");
  if (CONNECTOR_ICONS[key]) span.innerHTML = CONNECTOR_ICONS[key];
  return span;
}

// Statisk HTML markerer pladser med <span data-connector-logo="slack" data-size="20"></span>; de udfyldes her.
function fillConnectorLogos(root = document) {
  for (const slot of root.querySelectorAll("[data-connector-logo]")) {
    slot.replaceWith(connectorIcon(slot.dataset.connectorLogo, Number(slot.dataset.size) || 20));
  }
}

// Kun links, der er sikre at åbne fra et svar: https og mailto.
function safeActionUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "mailto:" ? url.href : null;
  } catch {
    return null;
  }
}

fillConnectorLogos();
