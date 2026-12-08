## Todos 

- One parent repository with .decisions for every quarter: {year}-Q{1-4}-{theme}
- Starting with a normal folder and moving to git submodules once there is a .github workflow

```bash
npm pkg set allowScripts.dprint=true --json
npm i dprint @dprint/bun
```

## Scaffolding Files

```json, dprint.json
{
  "bun": {
    "printWidth": 120,
    "tabWidth": 2,
    "useTabs": false,
    "singleQuote": true,
    "proseWrap": "always",
    "vueIndentScriptAndStyle": true,
    "singleAttributePerLine": false,
    "htmlWhitespaceSensitivity": "ignore"
  },
  "plugins": ["npm:@dprint/bun@0.0.4"]
}
```

```gitignore
# build output
dist/

# generated types
.astro/

# dependencies
node_modules/

# logs
npm-debug.log*
yarn-debug.log*
yarn-error.log*
pnpm-debug.log*

# environment variables
.env
.env.production

# macOS-specific files
.DS_Store

# office & libre office lock files
~$*.docx
.~lock*

# jetbrains settings
.idea/

# cloudflare
.wrangler
```

```json, .vscode/settings.json
{
  "terminal.integrated.defaultProfile.windows": "Git Bash",
  "workbench.browser.openLocalhostLinks": false,
  "editor.rulers": [120],
  "editor.wordWrapColumn": 120,
  "editor.tabSize": 2,
  "editor.insertSpaces": true,
  "editor.formatOnSave": true,
  "editor.defaultFormatter": "dprint.dprint"
}
```

```json, .vscode/extensions.json
{
  "recommendations": [
    "kilocode.kilo-code",
    "BeardedBear.beardedicons",
    "GitHub.github-vscode-theme",
    "dprint.dprint",
    "christian-kohler.npm-intellisense",
    "bashmish.es6-string-css",
    "tobermory.es6-string-html"
  ],
  "unwantedRecommendations": [
    "ms-azuretools.vscode-containers",
    "DavidAnson.vscode-markdownlint",
    "firefox-devtools.vscode-firefox-debug",
    "ms-edgedevtools.vscode-edge-devtools",
    "dbaeumer.vscode-eslint",
    "donjayamanne.githistory",
    "eamodio.gitlens",
    "ms-vscode.notepadplusplus-keybindings",
    "ms-vscode-remote.remote-containers",
    "ms-kubernetes-tools.vscode-kubernetes-tools"
  ]
}
```

