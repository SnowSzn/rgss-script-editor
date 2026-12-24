<p align="center">
    <img src='./icons/logo.png'>
</p>

<h1 align="center">RGSS Script Editor</h1>
<h3 align="center">An advanced script editor for RPG Maker XP/VX/VX Ace inside VSCode</h3>

## 📋 Table of Contents

- [📋 Table of Contents](#-table-of-contents)
- [✨ Features](#-features)
- [🖼️ Screenshots](#️-screenshots)
- [🛠️ Requirements](#️-requirements)
  - [Windows](#windows)
  - [Linux](#linux)
  - [macOS](#macos)
- [📦 Download](#-download)
- [🚀 Getting Started](#-getting-started)
  - [1. Open Your Project Folder](#1-open-your-project-folder)
  - [2. Extract Scripts](#2-extract-scripts)
  - [3. Use the Script Editor View](#3-use-the-script-editor-view)
  - [4. Run Your Game](#4-run-your-game)
  - [5. Debug Your Game (MKXP-Z)](#5-debug-your-game-mkxp-z)
- [🏗️ Building & Distributing Your Game](#️-building--distributing-your-game)
  - [1. Compile Your Scripts](#1-compile-your-scripts)
  - [2. Obfuscation Modes (Optional)](#2-obfuscation-modes-optional)
    - [Custom Obfuscation (External Command / MKXP-Z Bytecode)](#custom-obfuscation-external-command--mkxp-z-bytecode)
  - [3. Package Your Release Build](#3-package-your-release-build)
  - [4. Continue Developing](#4-continue-developing)
- [🐞 Known Issues](#-known-issues)
  - [\[SyntaxError\] Invalid Multibyte char (US-ASCII)](#syntaxerror-invalid-multibyte-char-us-ascii)
  - [\[LoadError\] no such file to load -- \[Errno::EINVAL\] Invalid argument](#loaderror-no-such-file-to-load----errnoeinval-invalid-argument)
    - [File Doesn’t Exist](#file-doesnt-exist)
    - [File Exists but Crashes](#file-exists-but-crashes)
  - [\[SystemStackError\] stack level too deep](#systemstackerror-stack-level-too-deep)
- [🙏 Contributors](#-contributors)

## ✨ Features

- Seamlessly extract and manage RPG Maker scripts as individual Ruby files.
- Integrated VS Code debugger for **MKXP-Z** (line & conditional breakpoints, stepping, expandable variables/RGSS types, Watch, Debug Console, and Break on Exception).
- Edit the game scripts in VSCode while the RPG Maker editor is open and the game is running.
- Organize your scripts in a tree view: folders and separators with drag & drop support.
- Copy, cut and paste scripts and folders anywhere in the tree view.
- Enable/disable scripts and folders to load or skip them when running the game.
- Run the game directly from VSCode with lots of customizable options.
- Process game exceptions with detailed backtrace visualization inside VSCode.
- RPG Maker default script list hierarchy has been replaced with a tree hierarchy.
- Backup and compile script bundles for distribution.
- Seamlessly change between active folders in the VSCode current workspace.
- File system watcher tracking your project's script folder for changes outside VSCode.
- Use version control software (Git) to track script changes visually on the script editor.

## 🖼️ Screenshots

![Editor View Collapsed](./images/feature-editor-collapsed.jpg)

![Editor View](./images/feature-editor.gif)

![Editor View 2](./images/feature-editor-2.gif)

![Run Game](./images/feature-run-game.gif)

![Game Exception](./images/feature-game-exception.gif)

## 🛠️ Requirements

### Windows

- [Visual Studio Code](https://code.visualstudio.com/)

### Linux

- [Visual Studio Code](https://code.visualstudio.com/)
- [Wine](https://www.winehq.org/) (preferably the latest version)
  - Wine should available on your system, which will be used to run the Windows game executable.
  - You can check if Wine is installed in your system with: `wine --version`
  - **IMPORTANT: If you use MKXP-Z for Linux you won't need to install Wine.**
    - Wine is only required for RPG Maker Windows executables.
    - Leave `rgssScriptEditor.gameplay.useWine` empty (`""`) to launch native Linux executables directly.
    - To see console output (`stdout`/`stderr`) in MKXP-Z, set `rgssScriptEditor.gameplay.launchMode` to `integrated` (VS Code terminal) or `external` (OS terminal).
  - You can also use any other Wine fork with this extension.

### macOS

- [Visual Studio Code](https://code.visualstudio.com/)
- **⚠️ Not officially tested ⚠️**

## 📦 Download

- [Visual Studio Code Marketplace](https://marketplace.visualstudio.com/items?itemName=SnowSzn.rgss-script-editor)
- [Open VSX Marketplace](https://open-vsx.org/extension/SnowSzn/rgss-script-editor)

## 🚀 Getting Started

### 1. Open Your Project Folder

Open the **root folder** of your RPG Maker project in VS Code (the one containing `Game.exe`). The extension will attempt to detect your RPG Maker version by checking for one of the following files in the data folder:

- `Data/Scripts.rxdata` (XP)
- `Data/Scripts.rvdata` (VX)
- `Data/Scripts.rvdata2` (VX Ace)

**If this data file is missing the extension won't work!**

### 2. Extract Scripts

When opening the project for the first time, the extension will prompt you to extract all scripts from the bundled file into individual Ruby `.rb` files. A **backup** of the original file is automatically created.

You can change the script output folder in the extension settings.

From now on, you should get rid of the RPG Maker script editor and create and manage scripts using the extension's editor in VS Code.

If you create new scripts using the native RPG Maker editor, that's still possible—but you'll need to extract them again before the extension can work with them properly.

### 3. Use the Script Editor View

A new icon will appear in the VS Code activity bar (usually at the left of the editor): <img src="./icons/logo.png" width="25"/>

This opens the **Script Editor View**, where you can manage scripts using folders, separators, drag-and-drop, enable/disable sections, rename, and more.

This view also determines the **load order** of the scripts when running the game.

You can toggle any section load status with each item checkbox.

If an item checkbox is not checked it won't be loaded when the game is executed.

### 4. Run Your Game

Press `F12` or use the button in the UI to launch your game. Via the extension settings you can customize:

- **Launch mode** (`rgssScriptEditor.gameplay.launchMode`): `direct` (no terminal), `integrated` (VS Code integrated terminal, recommended for MKXP-Z logs), or `external` (external OS terminal with built-in Linux presets or a `custom` command).
- **Arguments**: `editorTestMode` and `nativeConsole` checkboxes are automatically combined with any extra `customArguments`.
- **Execution behavior** (`runGameBehavior`): skip with a warning, restart running instances, or allow multiple instances.

### 5. Debug Your Game (MKXP-Z)

If your project runs on **MKXP-Z** (Ruby 3.x), you can debug your Ruby scripts directly inside VS Code with zero extra gems or configuration:

1. Place breakpoints in the gutter of any extracted `.rb` file (right-click a breakpoint to add a Ruby condition such as `i == 2` or `$game_party.gold > 100`).
2. Press **`F5`**, click **Debug Game** in the status bar, or run **RGSS Script Editor: Debug Game (MKXP-Z)** from the Command Palette.
3. While paused, you can:
   - Step through code (`Continue`, `Step Over`, `Step Into`, `Step Out`, `Pause`).
   - Inspect **Locals**, **Self / Instance**, and **Globals** (`$game_*`, `$data_*`, `$scene`, etc.) with expandable nested trees for objects, `Array` (paginated), `Hash`, `Struct`, and native RGSS types (`Color`, `Tone`, `Rect`, `Table`).
   - Evaluate and mutate live expressions in the **Debug Console** and **Watch** panel.
   - Toggle **Raised Exceptions (StandardError)** in the Breakpoints pane to break before an error terminates the game.

Optional `.vscode/launch.json` configuration:

```json
{
  "version": "0.2.0",
  "configurations": [
    {
      "type": "rgss",
      "request": "launch",
      "name": "Debug RGSS Game (MKXP-Z)",
      "stopOnEntry": false,
      "customArguments": []
    }
  ]
}
```

> **Note:** The debugger requires **MKXP-Z** (vanilla RPG Maker `Game.exe` binaries using Ruby 1.8/1.9 are not supported). Normal **Run Game (`F12`)** launches never load the debug agent and incur zero overhead.

## 🏗️ Building & Distributing Your Game

During development, your project's `Data/Scripts.<ext>` contains only the extension's **Script Loader**, which dynamically loads loose `.rb` files from `./Scripts` according to `load_order.txt`.

When creating a distributable build of your game, you should compile all enabled scripts back into a standard RPG Maker bundle (`Scripts.rxdata`, `Scripts.rvdata`, or `Scripts.rvdata2`) so players do not need loose `.rb` files or the Script Loader.

### 1. Compile Your Scripts

Press `Ctrl+F5` or run **RGSS Script Editor: Compile Enabled Scripts** from the Command Palette.

This packages all enabled scripts (in tree order) into `rgssScriptEditor.external.scriptsCompileFolder` (default: `./.rgss-script-editor/dist/Scripts.<ext>`).

Alternatively, from the tree view's `...` menu or Command Palette you can save directly to any custom path using:

- **Create a Bundle File With Enabled Sections**: exports a standard multi-section bundle.
- **Create an Obfuscated Bundle File With Enabled Scripts**: lets you pick an obfuscation mode, confirms the trade-offs, and opens a Save Dialog.

### 2. Obfuscation Modes (Optional)

You can configure `rgssScriptEditor.external.compileObfuscation` to control the output format of **Compile Enabled Scripts** (`Ctrl+F5`):

| Mode | Output | Reconstructible Tree | Notes |
| --- | --- | --- | --- |
| `none` *(default)* | Multi-section bundle | Yes | Preserves folders, script names, and separators. |
| `merge` | Single `Main` script | No | Concatenates all enabled scripts in order; removes folders, names, and separators. |
| `encoded` | Single encoded `Main` script | No | Merges all enabled scripts and wraps them in a self-contained random-key XOR + Zlib + Base64 loader (compatible with RGSS1/2/3 and MKXP-Z with no Ruby gems). |
| `custom` | Single transformed `Main` script | No | Merges all enabled scripts and runs them through an external command configured in `compileObfuscationCommand` (**trusted workspaces only**). |

> **Warning:** Bundles created with `merge`, `encoded`, or `custom` cannot reconstruct your folder/script tree if re-extracted, and runtime error backtraces will reference `Main` instead of individual `.rb` files. Always keep your development `./Scripts/` folder (and Git repository) as your source of truth.

#### Custom Obfuscation (External Command / MKXP-Z Bytecode)

The `custom` mode lets you plug any external script or tool into the compilation pipeline without adding Ruby gem dependencies to the extension:

1. The extension merges all enabled scripts into a temporary `${input}` Ruby file and prepares a temporary `${output}` path.
2. It executes `rgssScriptEditor.external.compileObfuscationCommand` (with `${input}`, `${output}`, and `${cwd}` replaced automatically).
3. If the command exits with code `0`, the extension reads `${output}`, packages it as `Main` inside `Scripts.<ext>`, and deletes the temporary files.

*(If you run **Create an Obfuscated Bundle File With Enabled Scripts → Custom** while `compileObfuscationCommand` is empty, VS Code will prompt you for a one-off command via an input box.)*

**Recommended folder convention:** store your custom compilation scripts inside `./.rgss-script-editor/compilation/` so they live alongside the extension's other project files and are automatically excluded when you remove `./.rgss-script-editor/` from your release build.

##### Example: Compiling to Ruby YARV Bytecode for MKXP-Z (XP / VX / VX Ace)

Projects running on **MKXP-Z** (Ruby 3.x) can compile the merged script directly to Ruby YARV binary bytecode:

1. **Match MKXP-Z's exact Ruby version:** `RubyVM::InstructionSequence.load_from_binary` requires the bytecode to be compiled with the **exact same Ruby `major.minor` version** embedded in your `mkxp-z` binary (for example, Ruby `3.1.x`).
   - You can check your `mkxp-z` Ruby version by logging `puts RUBY_VERSION` in your game.
   - Using a version manager such as `mise`, `rbenv`, or `asdf`, place a `.ruby-version` file in your project root (e.g. `3.1.0`) so `ruby` resolves to the matching version automatically—or point directly to the matching `ruby` binary path in `compileObfuscationCommand`.
2. **Create `./.rgss-script-editor/compilation/compile_yarv.rb`:**

```ruby
input_path, output_path = ARGV

source = File.read(input_path, encoding: 'UTF-8')
iseq = RubyVM::InstructionSequence.compile(source, 'Main', 'Main', 1)
binary = iseq.to_binary
b64 = [binary].pack('m0')

stub = <<~RUBY
  RubyVM::InstructionSequence.load_from_binary("#{b64}".unpack1("m0")).eval
RUBY

File.write(output_path, stub, encoding: 'UTF-8')
```

3. **Configure `.vscode/settings.json`:**

```json
{
  "rgssScriptEditor.external.compileObfuscation": "custom",
  "rgssScriptEditor.external.compileObfuscationCommand": [
    "ruby",
    "${cwd}/.rgss-script-editor/compilation/compile_yarv.rb",
    "${input}",
    "${output}"
  ]
}
```

> **Note:** The extension only provides the `${input}` → `${output}` hook; you are responsible for ensuring your external tool outputs valid Ruby compatible with your target runtime (RGSS1/2/3 or MKXP-Z).

### 3. Package Your Release Build

To avoid disrupting your development setup, always assemble your release in a **separate copy** of your project:

1. Copy your project to a dedicated release folder (e.g. `MyGame-Release/`).
2. Replace `Data/Scripts.<ext>` inside the **release folder** with your compiled bundle from `./.rgss-script-editor/dist/Scripts.<ext>`.
3. Remove development-only files and folders from the **release folder**:
   - `./Scripts/` (loose `.rb` files and `load_order.txt`)
   - `./.rgss-script-editor/` (backups, logs, `dist/`, and any custom `compilation/` scripts)
   - `.git/`, `.vscode/`, `.ruby-version`, and any other editor/VCS metadata
4. *(Optional, RPG Maker encrypted archive)* If you want to pack assets into `Game.rgssad` / `Game.rgss2a` / `Game.rgss3a`, open the **release folder** in RPG Maker after step 2 and run **File -> Compress Game Data**.
5. Launch the game directly from the **release folder** (`Game.exe` or `mkxp-z`) to confirm it starts cleanly without `./Scripts/`.

### 4. Continue Developing

Because you performed the replacement in a separate release copy, your original development folder still has the **Script Loader** in `Data/Scripts.<ext>` and your `./Scripts/` folder untouched—so you can keep editing immediately without re-extracting anything.

## 🐞 Known Issues

### \[SyntaxError] Invalid Multibyte char (US-ASCII)

**Applies only to extension versions before v1.5.0**

Ruby cannot determine file encoding without a magic comment. If you see this error, make sure the script starts with:

```ruby
# encoding: utf-8
```

Enable the setting `rgssScriptEditor.extension.insertEncodingComment` to have this added automatically.

---

### \[LoadError] no such file to load -- \[Errno::EINVAL] Invalid argument

#### File Doesn’t Exist

Ensure the file exists and is correctly listed in `load_order.txt`. Scripts can be skipped using `#` at the start of the line.

#### File Exists but Crashes

Older RPG Maker versions using Ruby <1.9 cannot handle special characters in file paths.

Avoid using characters like `■` or `▼` in filenames, also wide characters like japanese or chinese causes this error too.

The versions of RPG Maker affected are:

- RPG Maker XP
- RPG Maker VX

Valid script names should only contain ASCII letters:

```
Good: Script_1.rb, My-Script.rb
Bad: ▼ Script.rb, スクリプト.rb
```

**If you use MKXP-Z or any other implementation that is based in Ruby v1.9+ (RPG Maker VX Ace), this restriction doesn’t apply.**

Please set the setting `rgssScriptEditor.extension.scriptNameValidation` to `auto` or `enabled` to let the extension remove invalid characters from script names. Only disable this setting if you are sure the Ruby version you are using is safe using wide characters.

---

### \[SystemStackError] stack level too deep

Occurs when reloading the script loader at runtime, usually due to aliasing methods repeatedly.

Example problematic code:

```ruby
class Scene_Base
  alias reset_script_loader update
  def update
    reset_script_loader
    raise ScriptLoader::ResetLoader if Input.press?(:F5)
  end
end
```

Use a check before aliasing:

```ruby
class Scene_Base
  alias reset_script_loader update unless method_defined?(:reset_script_loader)
  def update
    reset_script_loader
    raise ScriptLoader::ResetLoader if Input.press?(:F5)
  end
end
```

**This feature is very experimental and can lead to undefined behavior. Use with caution.**

## 🙏 Contributors

- [marshal](https://github.com/hyrious/marshal)
