## Prerequisites at a glance

Papilot runs on your computer (macOS, Windows or Linux) so your files, Git history, TeX compiler and agent sign-ins stay local:

- **Desktop app** ([papilot.ai/#download](https://papilot.ai/#download)): bundles its own Node.js runtime. You need **Git**, a **TeX distribution** with `latexmk` and `synctex` (MacTeX on macOS; TeX Live or MiKTeX with Perl on Windows; TeX Live on Linux), and **one configured AI agent**.
- **CLI (`npm install -g papilot`) or source checkout**: also needs **Node.js 22.22+**. See [Installation](installation.md) for platform packages, WSL, Nix and CLI options.

On first launch, the desktop app includes a prebuilt **Papilot paper** sample PDF that you can read and explore even before installing TeX; compiling revisions requires Git and TeX.

## Six steps to one reviewed revision

1. **Install and launch Papilot.** Download the desktop installer for macOS, Windows or Linux from [papilot.ai/#download](https://papilot.ai/#download) (or install via Homebrew, Scoop, WinGet, APT, AUR or npm — see [Installation](installation.md)).
   - On Windows, first launch lets you choose between **WSL** (recommended for Linux TeX Live and agent CLIs) and native **Windows**; switch anytime in **Settings → General → Environment**.
   - If Git or LaTeX is missing, a banner at the top of the workspace links directly to **Settings → Git** (**Check again**) and **Settings → LaTeX** (**Detect again**).

2. **Connect an agent.** Open **Settings → Agents** (`⌘,` on macOS, or the gear button at the bottom of the sidebar).
   - **Fastest built-in option**: select **Papilot Writer** and sign in with ChatGPT Plus/Pro, GitHub Copilot or an API key (Anthropic, OpenAI, Google, OpenRouter, DeepSeek, xAI, Moonshot, Z.ai, Mistral or MiniMax).
   - **Existing coding agent**: sign in to a CLI already on your machine (such as `codex login`, `claude auth login`, `copilot login`, `kimi login`, `agy`, `qwen`, `opencode auth login`, `pi` or `grok login`), then click **Reconnect** (or **Refresh**) in **Settings → Agents**. See [Agents & Models](agents.md).

3. **Open a document or start from a template.** Click **New document** (or **Import or open**):
   - **Open existing folder** (`File › Open Document…`, `⌘O` / `Ctrl+O`) edits your folder in place and initializes local Git history if needed.
   - **Import a copy** saves an independent copy from a ZIP, folder, arXiv URL, public GitHub URL or read-only Overleaf link; enable **Keep in sync with Overleaf** for live two-way Overleaf sync.
   - **Templates** creates a ready-to-compile folder from the offline **Example project** or any [Papilot Universe](https://papilot.ai/universe/) / Typst Universe template. See [Documents & Templates](papers-and-templates.md).

4. **Mark what should change on the PDF.** In **Manuscript**, use the marking toolbar beside the PDF (or at the bottom on a phone):
   - Choose **Note** (`T`) to drag across a sentence, or **Region** (`M`) to box an equation, table or figure, and write what should change. (With **Select** `V`, highlight text and click **Add note**.)
   - Click the right arrow on a note (or **Add to task** in **My notes**) to quote it into **New task**, pick an agent and model below the composer, and press **Enter** (`⌘Enter` / `Ctrl+Enter`).
   - Papilot runs the agent inside an isolated **Git worktree** copy — your manuscript files on disk remain untouched while the agent edits. See [Annotate & Read](annotate-and-read.md).

5. **Review every change typeset.** When the turn finishes, Papilot compiles a before-and-after PDF comparison:
   - Click **Accept** (`✓`) to keep a change in the task, **Reject** (`✕`) to exclude it (which returns any linked manuscript notes back to **Manuscript** so you never lose them), or **Comment** and **Send feedback** for another round.
   - Accepting a change records your decision inside the task; it **does not** modify your manuscript files yet.

6. **Apply or commit to your paper.** Once pending changes are decided, the save bar appears at the top of the review:
   - Click **Apply** (`Apply to workspace`) to write accepted edits into your paper's working files without creating a Git commit.
   - Or enter/generate (`✨`) a commit message and click **Commit** (`Commit to manuscript`) to write the accepted edits **and** record a clean local Git commit on your current branch.
   - Neither button pushes to a Git remote. Open **Version Management** and choose **Sync** (or **Push**) to push or pull Git commits; if linked to Overleaf, applied or committed changes sync automatically in about a second. See [Review & Save](review-and-save.md).

![The six-step Papilot workflow from opening a paper to committing and syncing](../assets/readme-showcase/flow.png)

## Language and appearance

- **Interface language**: **Settings → General → Language** follows your browser by default and offers {{uiLanguageCount}} languages ({{uiLanguageList}}). Your paper, comments and conversations keep whatever language you write them in. Generated Git commit messages have an independent setting in **Settings → Git → Commit message language**.
- **Appearance**: **Settings → Appearance** switches between **Light**, **Dark** and **System**, with independent PDF page appearance controls so equations, figures and green/red diff highlights stay legible in dark mode.

## Arrange panels and windows

- **Tabs side by side**: New task, the source editor and task chats are tabs in the side panels, around the PDF or a task's review. Opening a task from the list reuses a single italic preview tab rather than piling up tabs; double-click the tab, drag or split it, type or reply in the chat, or right-click and choose **Keep open** to pin it so later tasks open beside it. Right-click a tab to close it or **Close other tabs**. When there are more tabs than fit, they narrow, then scroll. A task that changed files shows its comparison in place of the PDF; one that only answered shows the PDF.
- **Close a tab in the desktop app**: press **⌘W** on macOS or **Ctrl+W** on Windows/Linux to close the active task chat or source tab in the focused window. Tasks stay in the task list and source drafts are kept. **⌘⇧W** / **Ctrl+Shift+W** closes the window. New task stays pinned; with no closable visible tabs, **⌘W** / **Ctrl+W** closes the window.
- **Group tabs**: drag a tab onto another group's tabs to move it there, onto the lower part of a group to split it into a group below, near the left, right or bottom edge of the page to dock it in a group of its own, or onto the middle of the page to float it. From the keyboard, the position button's **Move tab to a new group** and **Merge with another group** do the same, and the arrow keys move between a group's tabs. **Escape** cancels a drag.
- **Dock or float a group**: each group's position button, at the end of its tabs, docks it on the right, the left or the bottom, floats it over the page, or fills the window with it. Drag that button, or the empty space beside the tabs, to move the whole group: dropped near another edge it docks there, and anywhere else it floats. Groups on the same side share its width; drag the edge between them and the page, or any edge or corner of a floating group, to resize; double-click to restore the default size. **Hide panels** in the page's toolbar gives the PDF the whole area, and **Show panels** brings them back.
- **Use another display**: **Open in a new window** in the same menu, or dragging a group or a tab past the edge of the Papilot window, moves it into a window of its own with its tabs, drafts and menu. **Show panel window** in the toolbar brings it forward; choosing a place from its menu, or closing the window, docks it again where it was. On the source editor's tab, **Open in a new window** moves just the editor, with its unsaved text and undo history; **Move back here** returns it. In the desktop app, floating means a window of its own: dropping a tab or group on the page opens it in a window there, which you can move anywhere, and closing it docks the group on the right. The app reopens each window where you last closed it at your **Interface size**; in a browser, allow pop-ups for Papilot.
- **Reset**: the groups and their sizes are remembered in this browser; **Reset panel layout** puts every tab back in one group on the right. Windows narrower than 900 px keep one panel with every tab below the page, and phones show one panel at a time.

If any step does not behave as expected, jump straight to [Troubleshooting](troubleshooting.md) by symptom instead of starting over.
