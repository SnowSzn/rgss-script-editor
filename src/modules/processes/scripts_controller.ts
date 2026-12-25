import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as cp from 'child_process';
import * as zlib from 'zlib';
import * as marshal from '@hyrious/marshal';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import * as fileutils from '../utils/fileutils';
import * as strings from '../utils/strings';
import { TextDecoder } from 'util';
import { CompileObfuscation, Configuration } from '../utils/configuration';
import { logger } from '../utils/logger';

/**
 * Editor section instance type enumerator.
 */
export const enum EditorSectionType {
  /**
   * Represents a separator.
   */
  Separator = 1,

  /**
   * Represents a folder.
   */
  Folder,

  /**
   * Represents a Ruby script file.
   */
  Script,
}

/**
 * Script controller editor mode enumerator.
 */
export const enum ControllerEditorMode {
  MERGE = 1,
  MOVE,
}

/**
 * Options for creating an RPG Maker script bundle file.
 */
export type ControllerBundleOptions = {
  /**
   * Obfuscation mode applied to the generated bundle.
   * Defaults to {@link CompileObfuscation.NONE}.
   */
  obfuscation?: CompileObfuscation;

  /**
   * Section name used for the single entry when merging or encoding scripts.
   */
  mergedScriptName?: string;

  /**
   * External command template array used when {@link obfuscation} is {@link CompileObfuscation.CUSTOM}.
   */
  customCommand?: string[];

  /**
   * Optional cancellation token for aborting long-running external obfuscators.
   */
  cancellationToken?: vscode.CancellationToken;
};

/**
 * Default timeout in milliseconds for external custom obfuscation commands.
 */
const CUSTOM_OBFUSCATION_TIMEOUT_MS = 60_000;

/**
 * Expands a custom obfuscation command template with `${input}`, `${output}`, and `${cwd}`.
 * @param template Command template array.
 * @param vars Resolved placeholder values.
 * @returns Expanded `[binary, ...args]` array.
 */
export function expandObfuscationCommand(
  template: readonly string[],
  vars: { input: string; output: string; cwd: string }
): string[] {
  if (template.length === 0) {
    throw new Error(
      'Compile obfuscation is set to "custom", but "rgssScriptEditor.external.compileObfuscationCommand" is empty.'
    );
  }

  const usesOutput = template.some((item) => item.includes('${output}'));
  if (!usesOutput) {
    throw new Error(
      'Custom obfuscation command must include the "${output}" placeholder so the extension can read the transformed script.'
    );
  }

  const expanded = template.map((item) =>
    item
      .replace(/\$\{input\}/g, vars.input)
      .replace(/\$\{output\}/g, vars.output)
      .replace(/\$\{cwd\}/g, vars.cwd)
  );

  if (expanded[0].trim().length === 0) {
    throw new Error(
      'Custom obfuscation command resolved to an empty executable.'
    );
  }

  return expanded;
}

/**
 * Default section name used when creating a merged single-script bundle.
 */
const MERGED_BUNDLE_SCRIPT_NAME = 'Main';

/**
 * Matches a Ruby magic encoding comment line (e.g. `# encoding: utf-8` or `# coding: utf-8`).
 */
const RUBY_ENCODING_COMMENT_REGEXP = /^#\s*(?:en)?coding\s*[:=]\s*[\w-]+\s*$/i;

/**
 * Matches a standalone Ruby `__END__` marker line.
 */
const RUBY_END_MARKER_REGEXP = /^__END__\r?$/m;

/**
 * Controller create options type.
 */
type ControllerCreateOptions = {
  /**
   * Sets the checkbox state
   */
  checkboxState?: boolean;

  /**
   * Sets the collapsible state
   */
  collapsibleState?: vscode.TreeItemCollapsibleState;

  /**
   * Create contents.
   *
   * This is ignored for section that are not scripts.
   */
  contents?: string;

  /**
   * Whether to overwrite a editor section entry or not.
   */
  overwrite?: boolean;
};

/**
 * Controller determine type options type.
 */
type ControllerDetermineTypeOptions = {
  /**
   * Section path.
   */
  sectionPath: string;

  /**
   * Section contents (if any)
   *
   * Sections inside a RPG Maker bundle file should fill this
   * option to be treated properly.
   *
   * When this option is missing, the section path will be treated as a
   * file system entry.
   */
  sectionContents?: string;

  /**
   * Ensures that the given section path is *actually real*.
   *
   * This option is only taken into consideration when ``sectionContents`` is ``undefined`` since sections coming
   * from a bundle file does not exist in the file system yet.
   *
   * If set to a falsy value, the type will be determined **based on the likeness** to each section type.
   */
  isReal?: boolean;
};

/**
 * Controller determine section URI options type.
 */
type ControllerDetermineUriOptions = {
  /**
   * Whether the controller should avoid overwriting a section or not.
   */
  avoidOverwrite?: boolean;

  /**
   * Whether to ignore current editor mode or not.
   */
  ignoreEditorMode?: boolean;
};

/**
 * Controller editor section creation information type.
 */
type ControllerSectionInfo = {
  /**
   * Editor section parent.
   */
  parent: EditorSectionBase;

  /**
   * Editor section type.
   */
  type: EditorSectionType;

  /**
   * Editor section uri path.
   */
  uri: vscode.Uri;

  /**
   * Editor section position value.
   *
   * Set position to ``undefined`` to always append at the end.
   */
  position?: number;
};

/**
 * Script loader configuration type.
 *
 * This type is used to generate the script loader with the appropiate information.
 */
type LoaderScriptConfig = {
  /**
   * Scripts folder relative path.
   *
   * The path must be relative to the game's folder.
   */
  scriptsFolder: string;

  /**
   * Preload folder relative path.
   *
   * The path must be relative to the game's folder.
   */
  preloadFolder: string;

  /**
   * Loader script name shown in the RPG Maker built-in editor.
   */
  scriptName: string;

  /**
   * Load order TXT file name.
   *
   * The file that dictates the load order.
   *
   * File must exists inside ``scriptsFolder`` path.
   */
  loadOrderFileName: string;

  /**
   * Error file path.
   *
   * The file that creates the loader with the error output of the game process.
   */
  errorFilePath: string;

  /**
   * Skip script character.
   */
  skipCharacter: string;

  /**
   * Load order comment prefix.
   */
  commentCharacter: string;

  /**
   * Log file path.
   */
  logFilePath: string;

  /**
   * Logging mode.
   */
  logging: boolean;
};

/**
 * Regexp of blacklisted characters and combinations.
 *
 * All script section names must not match this regular expression.
 */
const BLACKLIST_REGEXP =
  /[\\\/:*?"<>|#\0]|\.rb|(\bCON\b|\bPRN\b|\bAUX\b|\bNUL\b|\bCOM[1-9]\b|\bLPT[1-9]\b)/gi;

/**
 * Regexp of blacklisted (optional) characters and combinations.
 *
 * This blacklist is only used depending on the Ruby version being used.
 *
 * Older Ruby versions (below v1.9) does not work properly with wide characters, hence this blacklist.
 *
 * Since v1.9, Ruby included support for multi-languages, which enables support for special characters that are represented with more bytes
 */
const BLACKLIST_OPT_REGEXP = /[^\x20-\x7E]/gi;

/**
 * Regexp of separators.
 *
 * Used to process path files to remove invalid characters.
 */
const SEPARATORS = /[\\\/]+/gi;

/**
 * Load order file name within the scripts folder.
 */
const LOAD_ORDER_FILE_NAME = 'load_order.txt';

/**
 * Prefix used for comment/header lines in the load order file.
 *
 * Uses `/` (present in {@link BLACKLIST_REGEXP}) so it can never collide with
 * valid section names, relative paths, or {@link EDITOR_SECTION_SKIPPED_CHARACTER}.
 */
const LOAD_ORDER_COMMENT_CHARACTER = '//';

/**
 * Header lines written at the top of the load order file.
 *
 * Every line starts with {@link LOAD_ORDER_COMMENT_CHARACTER} so both the
 * extension and the in-game Ruby script loader always ignore them.
 */
const LOAD_ORDER_HEADER_LINES = [
  `${LOAD_ORDER_COMMENT_CHARACTER} =============================================================================`,
  `${LOAD_ORDER_COMMENT_CHARACTER} RGSS Script Editor - Load Order File`,
  `${LOAD_ORDER_COMMENT_CHARACTER} =============================================================================`,
  `${LOAD_ORDER_COMMENT_CHARACTER} WARNING: This file is automatically generated and updated by the`,
  `${LOAD_ORDER_COMMENT_CHARACTER} RGSS Script Editor VS Code extension.`,
  `${LOAD_ORDER_COMMENT_CHARACTER}`,
  `${LOAD_ORDER_COMMENT_CHARACTER} Do NOT edit this file manually; any manual changes will be overwritten.`,
  `${LOAD_ORDER_COMMENT_CHARACTER} Use the RGSS Script Editor tree view in VS Code to reorder, add, remove,`,
  `${LOAD_ORDER_COMMENT_CHARACTER} or toggle scripts instead.`,
  `${LOAD_ORDER_COMMENT_CHARACTER} =============================================================================`,
];

/**
 * Name for the editor section separator instance.
 *
 * To avoid issues, it should include, at least, an invalid character from {@link BLACKLIST_REGEXP} invalid character list.
 */
const EDITOR_SECTION_SEPARATOR = '*separator*';

/**
 * Contents to identify an RPG Maker script entry as a folder
 *
 * This will be used when extracting scripts to detect whether the entry is a folder or not.
 */
const EDITOR_SECTION_FOLDER_CONTENTS =
  '# RGSS Script Editor folder (PLEASE DO NOT MODIFY THIS SCRIPT AT ALL)';

/**
 * Character used to mark a editor section as skipped.
 *
 * To avoid issues, this character should be included inside the {@link BLACKLIST_REGEXP} invalid character list.
 *
 * Also, make sure it is not present in other configuration constants (like {@link EDITOR_SECTION_SEPARATOR}).
 */
const EDITOR_SECTION_SKIPPED_CHARACTER = '#';

/**
 * Unique script section for this extension's external scripts loader script.
 *
 * Note: This value is used to uniquely identify the script loader this extension creates.
 */
const LOADER_SCRIPT_SECTION = 133_769_420;

/**
 * Name of the script loader inside the RPG Maker bundled file.
 */
const LOADER_SCRIPT_NAME = 'RGSS Script Editor Loader';

/**
 * Standardized file separator used for bundled scripts
 */
const BUNDLE_SCRIPT_SEP = '/';

/**
 * Maximum value to generate a script section for RPG Maker.
 *
 * Note: Should be set below {@link LOADER_SCRIPT_SECTION} to avoid a double section ID.
 */
const RPG_MAKER_SECTION_MAX_VAL = 133_769_419;

/**
 * Editor section base class.
 *
 * The virtual representation of a RPG Maker script section.
 */
export abstract class EditorSectionBase extends vscode.TreeItem {
  /**
   * Editor section collapsible states.
   */
  public static Collapsible = vscode.TreeItemCollapsibleState;

  /**
   * Editor section checkbox values.
   */
  public static CheckState = vscode.TreeItemCheckboxState;

  /**
   * Editor section empty theme icon.
   */
  public static EmptyIcon = new vscode.ThemeIcon(
    'rgss-script-editor-empty-icon'
  );

  /**
   * Editor section type.
   *
   * **Note: This attribute is inmutable and cannot be changed in subclasses.**
   */
  private readonly _type: number;

  /**
   * Editor section children.
   */
  protected _children: EditorSectionBase[];

  /**
   * Editor section parent.
   */
  protected _parent?: EditorSectionBase;

  /**
   * Editor section ID.
   */
  readonly id: crypto.UUID;

  /**
   * The {@link vscode.Uri Uri} of the resource representing this item.
   *
   * Will be used to derive the {@link vscode.TreeItem.label label}, when it is not provided.
   *
   * Will be used to derive the icon from current file icon theme, when {@link vscode.TreeItem.iconPath iconPath} has {@link vscode.ThemeIcon ThemeIcon} value.
   */
  resourceUri: vscode.Uri;

  /**
   * Constructor.
   * @param type Editor section type.
   * @param label Editor section label.
   * @param uri Editor section path.
   */
  constructor(type: number, label: string, uri: vscode.Uri) {
    super(label);
    this._type = type;
    this.resourceUri = uri;
    this.id = crypto.randomUUID();
    this._parent = undefined;
    this._children = [];
  }

  /**
   * Adds the given editor section instance as a new child of this one at the given position ``pos``.
   *
   * If the editor section is a child of another section it will remove it and add it to this editor section instance children.
   *
   * If position is not valid, it will be appended at the end.
   *
   * @param section Editor section.
   * @param section pos Editor section position.
   */
  abstract addChild(section: EditorSectionBase, pos?: number): void;

  /**
   * Recursively creates a new child instance and automatically inserts it into the children list of this editor section.
   *
   * This method recursively creates all needed child instances to create the child with the given information.
   *
   * If the creation is not possible, it returns ``undefined``.
   *
   * For example:
   * If a child is created with the path ``./some/folder/file.rb`` but the child ``some`` and/or ``folder``
   * does not exists it will create it before the last child (in this case, ``file.rb``) is created.
   * @param type Editor section type.
   * @param uri Editor section Uri path.
   * @param pos Editor section position.
   * @returns The last editor section child instance.
   */
  abstract createChild(
    type: EditorSectionType,
    uri: vscode.Uri,
    pos?: number
  ): EditorSectionBase | undefined;

  /**
   * Resets this editor section instance configuration based on the current atributes.
   *
   * This method must be used every time the attributes changes.
   */
  protected abstract _reset(): void;

  /**
   * Editor section type.
   */
  get type() {
    return this._type;
  }

  /**
   * Editor section children.
   */
  get children() {
    return this._children;
  }

  /**
   * Editor section parent.
   */
  get parent() {
    return this._parent;
  }

  /**
   * Gets the count of children instances of this editor section.
   * @returns Children list size.
   */
  getChildrenCount(): number {
    return this._children.length;
  }

  /**
   * Gets this editor section directory uri.
   * @returns Editor section directory
   */
  getDirectory(): vscode.Uri {
    return vscode.Uri.file(path.dirname(this.resourceUri.fsPath));
  }

  /**
   * Gets this editor section base name.
   * @returns Editor section name.
   */
  getBaseName(): string {
    return path.basename(this.resourceUri.fsPath);
  }

  /**
   * Gets this editor section name (full folder basename for folders, or filename without `.rb` for scripts).
   * @returns Editor section name.
   */
  getName(): string {
    if (this.isType(EditorSectionType.Folder)) {
      return path.basename(this.resourceUri.fsPath);
    }
    return path.parse(this.resourceUri.fsPath).name;
  }

  /**
   * Sets this instance parent reference to the given ``section``.
   *
   * If no argument is given, it resets the parent reference to ``undefined``.
   * @param section Editor section instance.
   */
  setParent(section?: EditorSectionBase) {
    this._parent = section;
  }

  /**
   * Sets this editor section description text on the tree view.
   *
   * When true, it is derived from resourceUri and when falsy, it is not shown.
   * @param description Description.
   */
  setDescription(description?: string | boolean) {
    this.description = description;
  }

  /**
   * Sets this editor section tooltip text on the tree view.
   *
   * The tooltip text when you hover over this item.
   * @param tooltip Tooltip.
   */
  setTooltip(tooltip?: string) {
    this.tooltip = tooltip;
  }

  /**
   * Sets this editor section checkbox state.
   *
   * The checkbox is used to determine whether this editor section is loaded or not.
   * @param state Checkbox state.
   */
  setCheckboxState(state?: vscode.TreeItemCheckboxState | boolean) {
    if (state === undefined) {
      this.checkboxState = undefined;
    } else {
      this.checkboxState = state
        ? EditorSectionBase.CheckState.Checked
        : EditorSectionBase.CheckState.Unchecked;
    }
  }

  /**
   * Sets this script section collapsible state.
   * @param state Collapsible state.
   */
  setCollapsibleState(state?: vscode.TreeItemCollapsibleState) {
    this.collapsibleState = state;
  }

  /**
   * Sets this editor section tree item icon.
   * @param icon Tree item icon.
   */
  setIcon(icon?: vscode.IconPath | vscode.Uri | string) {
    this.iconPath = icon ? icon : EditorSectionBase.EmptyIcon;
  }

  /**
   * Checks if this editor section is of the given ``type``.
   * @param type Editor section type.
   * @returns Whether it is the given type or not.
   */
  isType(type: EditorSectionType) {
    return this._type === type;
  }

  /**
   * Checks if this editor section path is the given ``uri`` path.
   * @param uri Uri path.
   * @returns Whether it is the given path or not.
   */
  isPath(uri: vscode.Uri) {
    return this.resourceUri.fsPath === uri.fsPath;
  }

  /**
   * Checks if this editor section path is the given ``uri`` path.
   *
   * This method performs a case insensitive comparison.
   * @param uri Uri path.
   * @returns Whether it is the given path or not.
   */
  isPathCaseCmp(uri: vscode.Uri) {
    return this.resourceUri.fsPath.toLowerCase() === uri.fsPath.toLowerCase();
  }

  /**
   * Checks if this editor section instance is currently loaded.
   * @returns Whether it is loaded or not.
   */
  isLoaded() {
    return this.checkboxState === EditorSectionBase.CheckState.Checked;
  }

  /**
   * Checks if this editor section instance is currently collapsed.
   *
   * If the instance cannot be collapsed it will always return ``false``.
   * @returns Whether is is collapsed or not.
   */
  isCollapsed() {
    return this.collapsibleState === EditorSectionBase.Collapsible.Collapsed;
  }

  /**
   * Checks if this editor section instance is currently expanded.
   *
   * If the instance cannot be expanded it will always return ``false``.
   * @returns Whether is is expanded or not.
   */
  isExpanded() {
    return this.collapsibleState === EditorSectionBase.Collapsible.Expanded;
  }

  /**
   * Checks if this editor section instance is the same as the given one.
   *
   * This method compares the attributes to check equality.
   * @param other Editor section instance.
   */
  isEqual(other: EditorSectionBase) {
    return (
      this.resourceUri === other.resourceUri &&
      this._type === other.type &&
      this._parent === other.parent &&
      this._children === other.children
    );
  }

  /**
   * Checks if the given ``uri`` path is inmediate to this editor section uri path.
   * @param uri Uri path.
   * @returns Whether it is inmediate of the path or not.
   */
  isInmediate(uri: vscode.Uri) {
    let relative = this.relative(uri);
    let tokens = this._tokenize(relative);
    return tokens.length <= 1;
  }

  /**
   * Gets the relative path from this editor section to the given ``uri`` path.
   * @param uri Uri Path.
   * @returns Relative uri path.
   */
  relative(uri: vscode.Uri) {
    return path.relative(this.resourceUri.fsPath, uri.fsPath);
  }

  /**
   * Clears this instance children list.
   *
   * All children instances will be removed and their parent references nullified.
   *
   * This method does not remove each child entry from the filesystem.
   */
  clear() {
    // Nullifies parent references
    this._children.forEach((child) => {
      child.setParent(undefined);
    });

    // Resets children list
    this._children = [];
  }

  /**
   * Marks all ancestor sections up to the root as loaded without altering their other children.
   *
   * Separators are ignored since they do not represent loaded scripts.
   */
  enableAncestors() {
    if (this.isType(EditorSectionType.Separator)) {
      return;
    }

    let ancestor = this._parent;
    while (ancestor) {
      ancestor.setCheckboxState(true);
      ancestor = ancestor.parent;
    }
  }

  /**
   * Disables this folder and its ancestors (excluding the root) whenever all of their
   * checkable children (scripts and subfolders, ignoring separators) are disabled.
   *
   * Folders with no checkable children at all are left unchanged.
   */
  disableIfNoLoadedChildren() {
    let current: EditorSectionBase | undefined = this;
    while (current && current.parent) {
      const checkableChildren = current.children.filter(
        (child) => !child.isType(EditorSectionType.Separator)
      );
      if (
        checkableChildren.length > 0 &&
        checkableChildren.every((child) => !child.isLoaded())
      ) {
        current.setCheckboxState(false);
        current = current.parent;
      } else {
        break;
      }
    }
  }

  /**
   * Alternates this editor section load status checkbox.
   *
   * Recursively updates all child sections:
   * - When enabling a section, marks all ancestor folders as loaded (without enabling their other children).
   * - When disabling a section, disables any ancestor folder whose checkable children are now all disabled.
   * @param state Checkbox state.
   */
  alternateLoad(state?: vscode.TreeItemCheckboxState | boolean) {
    this._setLoadRecursive(state);

    if (this.isLoaded()) {
      this.enableAncestors();
    } else {
      this._parent?.disableIfNoLoadedChildren();
    }
  }

  /**
   * Recursively sets the load status checkbox on this section and all descendants.
   * @param state Checkbox state.
   */
  private _setLoadRecursive(state?: vscode.TreeItemCheckboxState | boolean) {
    this.setCheckboxState(state);

    this._children.forEach((child) => {
      child._setLoadRecursive(state);
    });
  }

  /**
   * Renames this editor section instance uri path to ``uri``.
   *
   * The current tree item label will be updated using the new uri.
   *
   * This method updates all children to the new path in case this instance has children.
   * @param uri New uri path
   */
  rename(uri: vscode.Uri) {
    // Updates this instance information (preserving dots in folder names)
    this.resourceUri = uri;
    this.label = this.getName();

    // Triggers reset
    this._reset();

    // Recursively updates children instances
    this._children.forEach((child) => {
      let childPath = vscode.Uri.joinPath(
        this.resourceUri,
        child.getBaseName()
      );
      child.rename(childPath);
    });
  }

  /**
   * Checks if this instance has the given ``section`` as a child instance.
   *
   * If ``nested``, all nested children will be checked.
   * @param section Editor section instance.
   * @param nested Check nested children flag
   * @returns Whether it is a child or not.
   */
  hasChild(section: EditorSectionBase, nested?: boolean) {
    if (nested) {
      return this.nestedChildren().some((child) => {
        return child === section;
      });
    } else {
      return this._children.some((child) => {
        return child === section;
      });
    }
  }

  /**
   * Checks if this instance has a child equal to the given ``section``.
   *
   * If ``nested``, all nested children will be checked.
   *
   * This method uses the ``isEqual()`` method to evaluate truthiness.
   * @param section Editor section instance.
   * @param nested Check nested children flag
   * @returns Whether it has an equal child instance or not.
   */
  hasChildEqual(section: EditorSectionBase, nested?: boolean) {
    if (nested) {
      return this.nestedChildren().some((child) => {
        return child.isEqual(section);
      });
    } else {
      return this._children.some((child) => {
        return child.isEqual(section);
      });
    }
  }

  /**
   * Checks if this editor section instance has children instances or not.
   * @returns Whether it has children or not.
   */
  hasChildren() {
    return this._children.length > 0;
  }

  /**
   * Recursively returns all nested child instances from this editor section.
   * @returns Nested editor section instances.
   */
  nestedChildren(): EditorSectionBase[] {
    let children: EditorSectionBase[] = [];

    this._children.forEach((section) => {
      if (section.hasChildren()) {
        children.push(section, ...section.nestedChildren());
      } else {
        children.push(section);
      }
    });

    return children;
  }

  /**
   * Gets the child editor section at the given position.
   * @param pos Position
   * @returns Editor section child.
   */
  getChild(pos: number) {
    return this._children[pos];
  }

  /**
   * Gets the position of the given editor section inside this section children list.
   *
   * If the section is not found, it returns ``-1``.
   * @param section Editor section.
   */
  getChildPos(section: EditorSectionBase) {
    return this._children.indexOf(section);
  }

  /**
   * Deletes the editor section at the given position ``index``.
   *
   * Returns the deleted editor section.
   *
   * Returns ``undefined`` if the index is out-of-bounds or invalid.
   * @param index Delete index
   * @returns Deleted element.
   */
  deleteAt(index?: number) {
    if (!index || index < 0 || index >= this._children.length) {
      return undefined;
    }
    return this._children.splice(index, 1)[0];
  }

  /**
   * Deletes the given editor section instance from the children list.
   *
   * If deletion was successful it returns the removed element.
   *
   * If the element is not found it returns ``undefined``.
   * @param section Editor section.
   * @returns Deleted element.
   */
  deleteChild(section: EditorSectionBase): EditorSectionBase | undefined {
    let index = this._children.indexOf(section);

    if (index !== -1) {
      let child = this._children.splice(index, 1)[0];
      child.setParent(undefined);
      return child;
    }

    return undefined;
  }

  /**
   * Deletes all of the given editor section instances from the children list.
   *
   * It returns an array with all removed instances.
   *
   * If no elements are found it returns an empty array.
   * @param sections List of editor sections.
   * @returns List of deleted elements.
   */
  deleteChildren(...sections: EditorSectionBase[]): EditorSectionBase[] {
    let deleted: EditorSectionBase[] = [];

    sections.forEach((section) => {
      let item = this.deleteChild(section);
      if (item) {
        deleted.push(item);
      }
    });

    return deleted;
  }

  /**
   * Returns the first child instance that evaluates the predicate as true, and undefined otherwise.
   *
   * This method calls the given ``predicate`` for each child instance until it finds one
   * where predicate returns ``true``. If such element is found it is returned inmediately.
   *
   * If the ``nested`` flag is set, it will search each child recursively until found.
   * @param predicate Predicate function
   * @param nested Nested flag
   * @returns Child instance
   */
  findChild(
    predicate: (
      value: EditorSectionBase,
      index: number,
      obj: EditorSectionBase[]
    ) => boolean,
    nested?: boolean
  ) {
    if (nested) {
      return this.nestedChildren().find(predicate);
    } else {
      return this._children.find(predicate);
    }
  }

  /**
   * Returns all children instances that meets the condition specified in the ``predicate`` function.
   *
   * If the ``nested`` flag is set, it will apply the filter for each child recursively.
   * @param predicate Predicate function
   * @param nested Nested flag.
   * @returns Children instances.
   */
  filterChildren(
    predicate: (
      value: EditorSectionBase,
      index: number,
      array: EditorSectionBase[]
    ) => boolean,
    nested?: boolean
  ) {
    if (nested) {
      return this.nestedChildren().filter(predicate);
    } else {
      return this._children.filter(predicate);
    }
  }

  /**
   * Calls the specified callback function for all the child instances.
   *
   * The return value of the callback function is the accumulated result.
   *
   * If this editor section instance does not have children, it returns ``undefined``.
   * @param callback Callback function
   * @param nested Nested flag.
   * @returns Child instance
   */
  reduceChild(
    callback: (
      previousValue: EditorSectionBase,
      currentValue: EditorSectionBase,
      currentIndex: number,
      array: EditorSectionBase[]
    ) => EditorSectionBase,
    nested?: boolean
  ) {
    let children = nested ? this.nestedChildren() : this._children;
    return children.length > 0 ? children.reduce(callback) : undefined;
  }

  /**
   * Creates a string of this editor section instance.
   * @returns Editor section stringified.
   */
  toString(): string {
    return `${this.label}`;
  }

  /**
   * Creates a list of path elements by the given ``item``.
   *
   * This method splits ``path`` with the current OS path separator.
   * @param item Path
   * @returns List of elements
   */
  private _tokenize(item: string) {
    return item.split(path.sep);
  }
}

/**
 * Editor section separator class.
 */
class EditorSectionSeparator extends EditorSectionBase {
  /**
   * Constructor.
   * @param uri Editor section Uri path.
   */
  constructor(uri: vscode.Uri) {
    super(EditorSectionType.Separator, '', uri);
    this._reset();
  }

  setCheckboxState(
    state?: boolean | vscode.TreeItemCheckboxState | undefined
  ): void {
    super.setCheckboxState(undefined);
  }

  setCollapsibleState(state?: vscode.TreeItemCollapsibleState) {
    this.collapsibleState = EditorSectionBase.Collapsible.None;
  }

  isLoaded(): boolean {
    return true;
  }

  addChild(section: EditorSectionBase, pos?: number): void {
    this._children = [];
  }

  createChild(
    type: EditorSectionType,
    uri: vscode.Uri,
    pos?: number
  ): EditorSectionBase | undefined {
    return undefined;
  }

  rename(uri: vscode.Uri): void {
    super.rename(uri);
    this.label = '';
  }

  toString(): string {
    return 'Separator';
  }

  protected _reset() {
    this.setDescription(undefined);
    this.setTooltip('Separator');
    this.setCollapsibleState(EditorSectionBase.Collapsible.None);
    this.setCheckboxState(undefined);
    this.setIcon(undefined);
    this.command = undefined;
  }
}

/**
 * Editor section script class.
 */
class EditorSectionScript extends EditorSectionBase {
  /**
   * Constructor.
   * @param uri Editor section Uri path.
   */
  constructor(uri: vscode.Uri) {
    super(EditorSectionType.Script, path.parse(uri.fsPath).name, uri);
    this._reset();
  }

  setCollapsibleState(state?: vscode.TreeItemCollapsibleState) {
    this.collapsibleState = EditorSectionBase.Collapsible.None;
  }

  addChild(section: EditorSectionBase, pos?: number): void {
    this._children = [];
  }

  createChild(
    type: EditorSectionType,
    uri: vscode.Uri,
    pos?: number
  ): EditorSectionBase | undefined {
    return undefined;
  }

  protected _reset() {
    this.setDescription(undefined);
    this.setTooltip(this.resourceUri.fsPath);
    this.setCollapsibleState(EditorSectionBase.Collapsible.None);
    this.setCheckboxState(this.isLoaded());
    this.setIcon(vscode.ThemeIcon.File);
    this.command = {
      title: 'Open Script File',
      command: 'vscode.open',
      arguments: [this.resourceUri],
    };
  }
}

/**
 * Editor section folder class.
 */
class EditorSectionFolder extends EditorSectionBase {
  /**
   * Constructor.
   * @param uri Editor section Uri path.
   */
  constructor(uri: vscode.Uri) {
    super(EditorSectionType.Folder, path.basename(uri.fsPath), uri);
    this._reset();
  }

  setCollapsibleState(state?: vscode.TreeItemCollapsibleState) {
    if (!state) {
      return;
    }
    super.setCollapsibleState(state);
  }

  addChild(section: EditorSectionBase, pos?: number): void {
    // Checks whether section parent is this intance or not
    const sameParent = section.parent === this;

    // If the context is the same parent the value of pos must be fixed
    // since the section will be deleted and it can provoke a position mismatch
    if (sameParent) {
      const index = this.getChildPos(section);
      if (pos !== undefined && index !== -1 && pos > index) {
        pos--;
      }
    }

    // Delete section parent (either self or another)
    section.parent?.deleteChild(section);

    // Updates section parent reference to self
    section.setParent(this);

    // Inserts new section at the given position
    if (pos === undefined || pos < 0 || pos >= this._children.length) {
      this._children.push(section);
    } else {
      this._children.splice(pos, 0, section);
    }
  }

  createChild(
    type: EditorSectionType,
    uri: vscode.Uri,
    pos?: number
  ): EditorSectionBase | undefined {
    // Child instance
    let child: EditorSectionBase | undefined = undefined;

    // Determines whether child context is inmediate or nested
    if (this.isInmediate(uri)) {
      switch (type) {
        case EditorSectionType.Separator: {
          child = new EditorSectionSeparator(uri);
          break;
        }
        case EditorSectionType.Folder: {
          // Folders and files are unique in the file system.
          child = this.findChild((value) => value.isPath(uri));

          // Child already exists
          if (child) {
            return child;
          }

          // Create new child instance
          child = new EditorSectionFolder(uri);
          break;
        }
        case EditorSectionType.Script: {
          // Folders and files are unique in the file system.
          child = this.findChild((value) => value.isPath(uri));

          // Child already exists
          if (child) {
            return child;
          }

          // Create new child instance
          child = new EditorSectionScript(uri);
          break;
        }
      }

      // Process new immediate child and inherit parent load state by default
      this.addChild(child, pos);
      child.setCheckboxState(this.isLoaded());
      return child;
    } else {
      // Create parent first if it does not exists
      let parent = this.createChild(
        EditorSectionType.Folder,
        vscode.Uri.file(path.dirname(uri.fsPath))
      );

      // Create child in parent (must be inmediate at this point)
      return parent?.createChild(type, uri, pos);
    }
  }

  protected _reset() {
    this.setDescription(undefined);
    this.setTooltip(this.resourceUri.fsPath);
    this.setCollapsibleState(
      this.isCollapsed()
        ? EditorSectionBase.Collapsible.Collapsed
        : EditorSectionBase.Collapsible.Expanded
    );
    this.setCheckboxState(this.isLoaded());
    this.setIcon(vscode.ThemeIcon.Folder);
    this.command = undefined;
  }
}

/**
 * Scripts controller class.
 */
export class ScriptsController {
  /**
   * Determines that the RPG Maker scripts bundle file was not extracted.
   */
  public static readonly SCRIPTS_NOT_EXTRACTED = 100;

  /**
   * Determines that all scripts inside the project's bundle file were extracted.
   */
  public static readonly SCRIPTS_EXTRACTED = 150;

  /**
   * Determines that all scripts were imported successfully.
   */
  public static readonly SCRIPTS_IMPORTED = 180;

  /**
   * Determines if the script loader bundle was created.
   */
  public static readonly LOADER_BUNDLE_CREATED = 200;

  /**
   * Determines if the bundle file using the extracted scripts was created.
   */
  public static readonly BUNDLE_CREATED = 300;

  /**
   * Determines if a standalone Ruby script file was created.
   */
  public static readonly SCRIPT_CREATED = 350;

  /**
   * Extension configuration instance.
   */
  private _config?: Configuration;

  /**
   * Load order file Uri path.
   */
  private _loadOrderFilePath?: vscode.Uri;

  /**
   * Script section root instance.
   */
  private _root: EditorSectionFolder;

  /**
   * Script clipboard buffer.
   */
  private _clipboard: EditorSectionBase[];

  /**
   * Script clipboard mode.
   *
   * Determines whether the paste operation is cutting or pasting.
   */
  private _clipboardCut: boolean;

  /**
   * Controller drop mode.
   */
  private _editorMode: ControllerEditorMode;

  /**
   * UTF-8 text decoder instance.
   */
  private _textDecoder: TextDecoder;

  /**
   * Constructor.
   */
  constructor() {
    this._root = new EditorSectionFolder(vscode.Uri.file('undefined'));
    this._root.setCheckboxState(true);
    this._editorMode = ControllerEditorMode.MERGE;
    this._textDecoder = new TextDecoder('utf8');
    this._clipboard = [];
    this._clipboardCut = false;
  }

  /**
   * Load order file Uri path.
   */
  get loadOrderFilePath() {
    return this._loadOrderFilePath;
  }

  /**
   * Root editor section instance.
   */
  get root() {
    return this._root;
  }

  /**
   * Controller drop mode.
   */
  get editorMode() {
    return this._editorMode;
  }

  /**
   * Gets the current drop mode as a string.
   * @returns Drop mode stringified
   */
  getEditorModeString() {
    switch (this._editorMode) {
      case ControllerEditorMode.MERGE:
        return strings.EDITOR_MODE_MERGE;
      case ControllerEditorMode.MOVE:
        return strings.EDITOR_MODE_MOVE;
      default:
        return strings.EDITOR_MODE_UNKNOWN;
    }
  }

  /**
   * Sets the controller drop mode to the given value.
   * @param mode Drop mode
   */
  setEditorMode(mode: ControllerEditorMode) {
    logger.logInfo(`Changing editor mode to: ${mode}`);
    this._editorMode = mode;
  }

  /**
   * Updates the scripts controller instance attributes.
   * @param config Configuration.
   */
  async update(config: Configuration) {
    this._config = config;
    this._restart();
  }

  /**
   * Reloads the script tree from disk by re-reading `load_order.txt`, scanning
   * for newly added or removed files, and rewriting `load_order.txt`.
   */
  reload() {
    this._restart();
  }

  /**
   * Returns the normalized relative paths of all currently collapsed folders.
   * @returns Array of normalized relative folder paths.
   */
  getCollapsedFolders(): string[] {
    const collapsed: string[] = [];
    for (const section of this._root.nestedChildren()) {
      if (section.isType(EditorSectionType.Folder) && section.isCollapsed()) {
        const relativePath = fileutils.normalize(
          this._root.relative(section.resourceUri),
          'linux'
        );
        collapsed.push(relativePath);
      }
    }
    return collapsed;
  }

  /**
   * Applies collapsed state to folders whose normalized relative paths match the given list.
   * @param relativePaths Array of normalized relative folder paths to collapse.
   */
  applyCollapsedFolders(relativePaths: readonly string[]) {
    if (relativePaths.length === 0) {
      return;
    }

    const collapsedSet = new Set(relativePaths);
    for (const section of this._root.nestedChildren()) {
      if (section.isType(EditorSectionType.Folder)) {
        const relativePath = fileutils.normalize(
          this._root.relative(section.resourceUri),
          'linux'
        );
        if (collapsedSet.has(relativePath)) {
          section.setCollapsibleState(EditorSectionBase.Collapsible.Collapsed);
        }
      }
    }
  }

  /**
   * Sets the collapsible state for every folder in the tree.
   * @param state Target collapsible state (`Collapsed` or `Expanded`).
   * @returns Number of folders updated.
   */
  setAllFoldersCollapsibleState(
    state: vscode.TreeItemCollapsibleState
  ): number {
    let count = 0;
    for (const section of this._root.nestedChildren()) {
      if (section.isType(EditorSectionType.Folder)) {
        section.setCollapsibleState(state);
        count++;
      }
    }
    return count;
  }

  /**
   * Returns `true` if the tree contains at least one folder and every folder is collapsed.
   * @returns Whether all folders are collapsed.
   */
  areAllFoldersCollapsed(): boolean {
    let hasFolders = false;
    for (const section of this._root.nestedChildren()) {
      if (section.isType(EditorSectionType.Folder)) {
        hasFolders = true;
        if (!section.isCollapsed()) {
          return false;
        }
      }
    }
    return hasFolders;
  }

  /**
   * Asynchronously checks if the current RPG Maker project has extracted all scripts from the bundle file previously.
   *
   * **The promise is resolved when the extraction is done with a code number.**
   *
   * **If the check fails it rejects the promise with an error instance.**
   * @returns A promise
   * @throws An error if checking is not possible
   */
  async checkScripts(): Promise<number> {
    logger.logInfo(`Checking project's bundle scripts file status...`);
    let bundleFilePath = this._config?.determineBundleFilePath();

    logger.logInfo(`Bundle file path is: "${bundleFilePath?.fsPath}"`);
    if (!bundleFilePath) {
      throw new Error('Cannot check bundle scripts due to invalid values!');
    }

    // Reads RPG Maker bundle binary file
    let bundle = this._readBundleFile(bundleFilePath.fsPath);

    // Checks if there is scripts left
    if (this._checkValidExtraction(bundle)) {
      return ScriptsController.SCRIPTS_NOT_EXTRACTED;
    } else {
      return ScriptsController.SCRIPTS_EXTRACTED;
    }
  }

  /**
   * Asynchronously extracts the given RPG Maker bundle file to the scripts directory.
   *
   * This method will check first if the extraction is valid for the current project.
   *
   * The scripts folder is automatically created if it does not exists.
   *
   * The root editor section instance is automatically updated with the new instances.
   *
   * **The promise is resolved when the extraction is done with a code number.**
   *
   * **If the extraction was impossible it rejects the promise with an error.**
   * @returns A promise
   * @throws An error if extraction is not possible
   */
  async extractScripts(): Promise<number> {
    const bundleFilePath = this._config?.determineBundleFilePath();
    logger.logInfo('Extracting scripts from RPG Maker bundle file...');
    logger.logInfo(`Bundle file path is: "${bundleFilePath?.fsPath}"`);
    logger.logInfo(`Scripts root path is: "${this._root.resourceUri}"`);

    // Checks bundle file path validness
    if (!bundleFilePath) {
      throw new Error(`Cannot extract scripts due to invalid values!`);
    }

    // Reads bundle file (may throw an error if it does not exists)
    const bundle = this._readBundleFile(bundleFilePath.fsPath);

    // Checks whether extraction is needed or not
    if (!this._checkValidExtraction(bundle)) {
      return ScriptsController.SCRIPTS_NOT_EXTRACTED;
    }

    // Iterate through the bundle file extracting each script section
    for (let i = 0; i < bundle.length; i++) {
      // Gets bundle entry info
      const bundleNumber = bundle[i][0] as number;
      const bundleName = bundle[i][1] as string;
      const bundleCode = bundle[i][2] as string;

      // Ignores this extension loader script
      if (this._isExtensionLoader(bundleNumber)) {
        continue;
      }

      // Determines section's base info
      const baseName = this._processScriptPath(bundleName);
      const baseCode = bundleCode.trim();

      // Determine editor section type
      const sectionType = this.determineSectionType({
        sectionPath: baseName,
        sectionContents: baseCode,
        isReal: false,
      });
      if (!sectionType) {
        continue;
      }

      // Determines new section info
      let sectionInfo = this.determineSectionInfo(
        sectionType,
        baseName,
        this._root,
        {
          ignoreEditorMode: true,
          avoidOverwrite: true,
        }
      );

      // Create the new section
      this.sectionCreate(
        {
          parent: sectionInfo.parent,
          type: sectionInfo.type,
          uri: sectionInfo.uri,
          position: sectionInfo.position,
        },
        { checkboxState: true, contents: baseCode }
      );
    }
    return ScriptsController.SCRIPTS_EXTRACTED;
  }

  /**
   * Asynchronously imports all scripts inside the given RPG Maker bundle file.
   *
   * This method will read all scripts inside the bundle file and export it to the scripts directory.
   *
   * This method can overwrite existing scripts.
   * @param targetBundle Target bundle file
   * @returns A promise
   * @throws An error if import is not possible
   */
  async importScripts(targetBundle: vscode.Uri): Promise<number> {
    logger.logInfo(
      `Importing scripts from the bundle file: "${targetBundle.fsPath}"`
    );

    // Reads bundle file (may throw an error if it is not valid)
    const bundle = this._readBundleFile(targetBundle.fsPath);

    // Determines import folder info
    const folderInfo = this.determineSectionInfo(
      EditorSectionType.Folder,
      path.parse(targetBundle.fsPath).name,
      this._root,
      {
        ignoreEditorMode: true,
        avoidOverwrite: true,
      }
    );

    // Creates import folder section
    let parent: EditorSectionBase = this.sectionCreate(folderInfo, {
      checkboxState: true,
    })!;

    // Iterate through the bundle file extracting each script section
    for (let i = 0; i < bundle.length; i++) {
      // Gets bundle entry info
      const bundleNumber = bundle[i][0] as number;
      const bundleName = bundle[i][1] as string;
      const bundleCode = bundle[i][2] as string;

      // Ignores this extension loader script
      if (this._isExtensionLoader(bundleNumber)) {
        continue;
      }

      // Determines section's base info
      const baseName = this._processScriptPath(bundleName);
      const baseCode = bundleCode.trim();

      // Determine editor section type
      const sectionType = this.determineSectionType({
        sectionPath: baseName,
        sectionContents: baseCode,
        isReal: false,
      });
      if (!sectionType) {
        continue;
      }

      // Determines new section info
      let sectionInfo = this.determineSectionInfo(
        sectionType,
        baseName,
        parent,
        {
          ignoreEditorMode: true,
          avoidOverwrite: true,
        }
      );

      // Create the new section
      this.sectionCreate(sectionInfo, {
        checkboxState: true,
        contents: baseCode,
      });
    }
    return ScriptsController.SCRIPTS_IMPORTED;
  }

  /**
   * Asynchronously creates a RPG Maker bundle file.
   *
   * This method will create a packaged RPG Maker bundle file with all of the given editor sections
   *
   * This method creates all nested folders needed to create the bundle file.
   *
   * **The promise is resolved when the creation is done with a code number.**
   *
   * **If the creation was impossible it rejects the promise with an error.**
   * @param sections List of editor sections
   * @param destination Destination path
   * @returns A promise
   * @throws An error if creation fails.
   */
  async createBundle(
    sections: readonly EditorSectionBase[],
    destination: vscode.Uri,
    options?: ControllerBundleOptions
  ): Promise<number> {
    logger.logInfo('Creating bundle file...');
    logger.logInfo(`Destination path: "${destination.fsPath}"`);

    // Prepares RPG Maker bundle according to the requested obfuscation level
    const obfuscation = options?.obfuscation ?? CompileObfuscation.NONE;
    const scriptName = options?.mergedScriptName ?? MERGED_BUNDLE_SCRIPT_NAME;
    const bundle: any[][] =
      obfuscation === CompileObfuscation.NONE
        ? this._buildStandardBundle(sections)
        : await this._buildMergedBundle(sections, scriptName, obfuscation, {
            customCommand: options?.customCommand,
            cancellationToken: options?.cancellationToken,
          });

    // Marshalizes the bundle file contents
    let bundleMarshalized = marshal.dump(bundle, {
      hashStringKeysToSymbol: true,
    });

    // Creates the folder if it does not exists already
    fileutils.createFolder(path.dirname(destination.fsPath), {
      recursive: true,
      overwrite: false,
    });

    // Creates bundle file
    fs.writeFileSync(destination.fsPath, bundleMarshalized, {
      flag: 'w',
    });
    return ScriptsController.BUNDLE_CREATED;
  }

  /**
   * Asynchronously creates a standalone Ruby (`.rb`) file from the given
   * editor sections, applying the requested merge or obfuscation mode.
   *
   * Useful for generating single-file or obfuscated `.rb` scripts (for example,
   * to place inside `.rgss-script-editor/preload/`).
   * @param sections List of editor sections.
   * @param destination Destination `.rb` file URI.
   * @param options Optional obfuscation mode, script name, custom command, and cancellation token.
   * @returns `ScriptsController.SCRIPT_CREATED` upon success.
   */
  async createObfuscatedScript(
    sections: readonly EditorSectionBase[],
    destination: vscode.Uri,
    options?: ControllerBundleOptions
  ): Promise<number> {
    logger.logInfo('Creating standalone Ruby script file...');
    logger.logInfo(`Destination path: "${destination.fsPath}"`);

    const obfuscation = options?.obfuscation ?? CompileObfuscation.MERGE;
    const scriptName =
      options?.mergedScriptName ?? path.basename(destination.fsPath);
    const finalCode = await this._buildObfuscatedCode(
      sections,
      scriptName,
      obfuscation,
      {
        customCommand: options?.customCommand,
        cancellationToken: options?.cancellationToken,
      }
    );

    fileutils.createFolder(path.dirname(destination.fsPath), {
      recursive: true,
      overwrite: false,
    });

    fs.writeFileSync(destination.fsPath, finalCode, {
      encoding: 'utf8',
      flag: 'w',
    });
    return ScriptsController.SCRIPT_CREATED;
  }

  /**
   * Creates a back up of the current load order file at the given URI path.
   *
   * **If the creation was impossible it rejects the promise with an error.**
   * @param uri Back up URI path
   */
  async createLoadOrderBackUp(uri: vscode.Uri) {
    logger.logInfo(`Backing up load order file at: ${uri.fsPath}...`);

    // Checks load order path validness
    if (!this._loadOrderFilePath) {
      throw new Error(
        'Cannot create load order back up because load order path is invalid!'
      );
    }

    // Creates the backup file
    fileutils.copyFile(this._loadOrderFilePath?.fsPath, uri.fsPath, {
      recursive: true,
      overwrite: true,
    });
  }

  /**
   * Asynchronously overwrites the RPG Maker bundle file to create the script loader inside of it.
   *
   * For security reasons, it always creates a backup file of the bundle file inside the given folder.
   *
   * **The promise is resolved when the creation is done with a code number.**
   *
   * **If the creation was impossible it rejects the promise with an error.**
   * @returns A promise
   * @throws An error when creation is not possible
   */
  async createLoader(): Promise<number> {
    logger.logInfo('Creating script loader bundle file...');
    const bundleFilePath = this._config?.determineBundleFilePath();
    const scriptsFolderPath = this._config?.configScriptsFolder();
    const preloadFolderPath = this._config?.configPreloadFolder() || '';
    const loaderLogging = this._config?.configLoaderLogging() || false;
    const gameOutputFile = this._config?.fromProject(
      this._config?.determineGameLogPath()
    );
    const loaderLogFile = this._config?.fromProject(
      this._config.determineLoaderLogPath()
    );

    logger.logInfo(`RPG Maker bundle file path: "${bundleFilePath?.fsPath}"`);
    logger.logInfo(`Scripts folder relative path: "${scriptsFolderPath}"`);
    logger.logInfo(`Preload folder relative path: "${preloadFolderPath}"`);
    logger.logInfo(`Game output file: "${gameOutputFile}"`);
    logger.logInfo(`Script loader log file: "${loaderLogFile}"`);
    logger.logInfo(`Script loader logging: ${loaderLogging}`);
    if (
      !bundleFilePath ||
      !scriptsFolderPath ||
      !gameOutputFile ||
      !loaderLogFile
    ) {
      throw new Error(
        'Cannot create script loader bundle due to invalid values!'
      );
    }

    // Checks if the backup is needed
    const oldBundle = this._readBundleFile(bundleFilePath.fsPath);
    if (this._checkValidExtraction(oldBundle)) {
      const backUpFilePath = this._config?.processBackupFilePath(
        path.basename(bundleFilePath.fsPath)
      );

      logger.logInfo(`Resolved backup file: "${backUpFilePath?.fsPath}"`);
      if (!backUpFilePath) {
        throw new Error(
          `It was not possible to create a backup because the path: "${backUpFilePath}" is invalid!`
        );
      }

      // Create backup of the bundle file
      logger.logInfo('Backing up original RPG Maker bundle file...');
      fileutils.copyFile(bundleFilePath.fsPath, backUpFilePath.fsPath, {
        recursive: true,
        overwrite: true,
      });
      logger.logInfo('Backup completed!');
    } else {
      logger.logInfo(`A backup of the RPG Maker bundle file is not necessary!`);
    }

    // Create script loader bundle file
    logger.logInfo('Creating script loader bundle file...');
    let bundle: any[][] = [[]];
    bundle[0][0] = LOADER_SCRIPT_SECTION;
    bundle[0][1] = LOADER_SCRIPT_NAME;
    bundle[0][2] = zlib.deflateSync(
      this._scriptLoaderCode({
        scriptsFolder: scriptsFolderPath,
        preloadFolder: preloadFolderPath,
        scriptName: LOADER_SCRIPT_NAME,
        loadOrderFileName: LOAD_ORDER_FILE_NAME,
        errorFilePath: gameOutputFile,
        skipCharacter: EDITOR_SECTION_SKIPPED_CHARACTER,
        commentCharacter: LOAD_ORDER_COMMENT_CHARACTER,
        logFilePath: loaderLogFile,
        logging: loaderLogging,
      }),
      {
        level: zlib.constants.Z_BEST_COMPRESSION,
        finishFlush: zlib.constants.Z_FINISH,
      }
    );

    // Marshalizes the bundle file contents
    let bundleMarshalized = marshal.dump(bundle, {
      hashStringKeysToSymbol: true,
    });

    // Overwrite bundle data
    fs.writeFileSync(bundleFilePath.fsPath, bundleMarshalized, {
      flag: 'w',
    });
    return ScriptsController.LOADER_BUNDLE_CREATED;
  }

  /**
   * Asynchronously updates the load order file within the scripts folder.
   *
   * This method will overwrite the load order file if it already exists.
   *
   * If the load order file creation was successful it resolves the promise with the number of scripts written.
   *
   * If the load order file couldn't be created it rejects the promise with an error.
   * @returns A promise.
   * @throws An error when updating load order is not possible.
   */
  async updateLoadOrderFile(): Promise<number> {
    logger.logInfo(`Updating load order file...`);
    logger.logInfo(
      `Load order file path: "${this._loadOrderFilePath?.fsPath}"`
    );

    if (!this._loadOrderFilePath) {
      throw new Error('Cannot update load order file because path is invalid!');
    }

    let loadOrder = this._root.nestedChildren() || [];
    this._saveLoadOrder(loadOrder);
    return loadOrder.length;
  }

  /**
   * Creates a new editor section with the given information.
   *
   * This method makes sure that a file system entry exists for each editor section created.
   *
   * Due to Windows limitations, section names must be unique (case insensitive)
   * @param info New editor section information
   * @param options Options
   * @returns The new editor section
   * @throws An error when creation fails.
   */
  sectionCreate(
    info: ControllerSectionInfo,
    options?: ControllerCreateOptions
  ) {
    // Create child instance.
    let child = info.parent.createChild(info.type, info.uri, info.position);

    // Process child instance if creation was successful
    if (child) {
      // Apply explicit checkbox state if provided; otherwise keep inherited parent state
      if (options?.checkboxState !== undefined) {
        child.setCheckboxState(options.checkboxState);
      }

      // Ensure ancestor folders reflect that a descendant is loaded
      if (child.isLoaded()) {
        child.enableAncestors();
      }

      // Creates file system entry
      if (options?.overwrite || !fs.existsSync(child.resourceUri.fsPath)) {
        switch (child.type) {
          case EditorSectionType.Separator: {
            // Separators are not real files.
            break;
          }
          case EditorSectionType.Script: {
            // Make sure folder exists if nested
            fileutils.createFolder(child.getDirectory().fsPath, {
              recursive: true,
              overwrite: false,
            });

            // Create file
            fs.writeFileSync(
              child.resourceUri.fsPath,
              this._formatScriptCode(options?.contents || ''),
              {
                encoding: 'utf8',
                flag: 'w',
              }
            );
            break;
          }
          case EditorSectionType.Folder: {
            // Create folder
            fileutils.createFolder(child.resourceUri.fsPath, {
              recursive: true,
            });

            // Sets collapsible state (only if valid)
            if (options?.collapsibleState) {
              child.setCollapsibleState(options?.collapsibleState);
            }
            break;
          }
        }
      }
    }
    return child;
  }

  /**
   * Deletes the given ``target`` editor section instance.
   *
   * This method supports deleting folders recursively.
   * @param target Editor section
   * @returns Deleted section
   * @throws An error when deletion fails.
   */
  sectionDelete(target: EditorSectionBase) {
    const parent = target.parent;
    let child = parent?.deleteChild(target);

    // Process child deletion if found
    if (child) {
      // Deletes file system entry if it exists
      if (fs.existsSync(child.resourceUri.fsPath)) {
        switch (child.type) {
          case EditorSectionType.Separator: {
            // Separators are not real files.
            break;
          }
          case EditorSectionType.Script: {
            fs.unlinkSync(child.resourceUri.fsPath);
            break;
          }
          case EditorSectionType.Folder: {
            fs.rmSync(child.resourceUri.fsPath, { recursive: true });
            break;
          }
        }
      }

      // Disable parent/ancestors if all remaining checkable children are disabled
      parent?.disableIfNoLoadedChildren();
    }
    return child;
  }

  /**
   * Renames the given editor section instance to the specified uri.
   * @param target Editor section target
   * @param uri New uri path
   * @throws An error when renaming is not possible.
   */
  sectionRename(target: EditorSectionBase, uri: vscode.Uri) {
    switch (target.type) {
      case EditorSectionType.Separator: {
        // Separators are not real files.
        break;
      }
      case EditorSectionType.Folder:
      case EditorSectionType.Script: {
        let oldUri = target.resourceUri;
        if (oldUri.fsPath === uri.fsPath) {
          break;
        }

        // Update file system first so in-memory tree stays consistent if fs.renameSync throws
        fs.renameSync(oldUri.fsPath, uri.fsPath);

        // Rename in-memory section after disk rename succeeds
        target.rename(uri);
        break;
      }
    }
  }

  /**
   * Moves all editor sections in ``source`` to the specified ``target`` editor section.
   * @param source List of editor sections
   * @param target Target editor section
   * @returns Move operation success.
   * @throws An error if the operation is not possible
   */
  sectionMove(source: EditorSectionBase[], target: EditorSectionBase) {
    // Process list of sections from source
    let sections = this._collectParents(source);

    // Checks if source and target are the same section
    if (sections.every((value) => value === target)) {
      return false;
    }

    // Checks if target is a child of any section (source)
    if (sections.some((value) => this.sectionFind(target.resourceUri, value))) {
      return false;
    }

    // Perform move operation
    logger.logInfo(`Moving parents: ${sections} to: target: ${target}`);
    for (let i = 0; i < sections.length; i++) {
      const section = sections[i];

      // Determine parent section creation info
      const info = this.determineSectionInfo(
        section.type,
        section.getName(),
        target,
        {
          avoidOverwrite: true,
        }
      );

      // Increase the priority to keep the real order
      info.position =
        info.position !== undefined ? info.position + i : undefined;

      // Checks whether parent ref has not changed
      if (info.parent === section.parent) {
        section.parent.addChild(section, info.position);
      } else {
        // Renames (moves) section if not a separator (not a real file)
        if (!section.isType(EditorSectionType.Separator)) {
          fs.renameSync(section.resourceUri.fsPath, info.uri.fsPath);
        }

        const oldParent = section.parent;

        // Perform move operation
        info.parent.addChild(section, info.position);
        section.rename(info.uri);

        // Ensure ancestor folders reflect that a moved descendant is loaded
        if (section.isLoaded()) {
          section.enableAncestors();
        }

        // Disable previous parent/ancestors if all remaining checkable children are disabled
        oldParent?.disableIfNoLoadedChildren();
      }
    }
    return true;
  }

  /**
   * Alternates the current load status of the given editor section to the specified ``state``.
   * @param section Editor section
   * @param state New state
   */
  sectionAlternateLoad(
    section: EditorSectionBase,
    state: vscode.TreeItemCheckboxState | boolean
  ) {
    // Alternate based on type
    switch (section.type) {
      case EditorSectionType.Folder:
      case EditorSectionType.Script: {
        section.alternateLoad(state);
        break;
      }
    }
  }

  /**
   * Alternates the current collapse status of the given editor section to ``state``.
   * @param section Editor section
   * @param state New state
   */
  sectionAlternateCollapse(
    section: EditorSectionBase,
    state?: vscode.TreeItemCollapsibleState
  ) {
    // Alternate collapse status based on type
    switch (section.type) {
      case EditorSectionType.Folder:
        section.setCollapsibleState(state);
        break;
    }
  }

  /**
   * Cuts all editor sections into the scripts controller clipboard buffer.
   * @param sections Editor sections
   */
  sectionCut(sections: EditorSectionBase[]) {
    // Resets the clipboard for each copy operation
    this._clipboard = [];

    // Updates the clipboard with the editor section instances
    this._clipboard = this._collectParents(sections);

    // Enables clipboard cut flag
    this._clipboardCut = true;
  }

  /**
   * Copies all editor sections into the scripts controller clipboard buffer.
   * @param sections Editor sections
   */
  sectionCopy(sections: EditorSectionBase[]) {
    // Resets the clipboard for each copy operation
    this._clipboard = [];

    // Updates the clipboard with the editor section instances
    this._clipboard = this._collectParents(sections);

    // Disables clipboard cut flag
    this._clipboardCut = false;
  }

  /**
   * Pastes every editor section inside the clipboard buffer in ``target``.
   * @param target Editor section target
   * @returns Whether something was pasted or not
   */
  sectionPaste(target: EditorSectionBase): boolean {
    // Checks the clipboard flag to determine paste mode
    if (this._clipboardCut) {
      // Delegate work on this method when cutting sections
      logger.logInfo('Clipboard mode is cutting, delegating to section move.');
      this.sectionMove(this._clipboard, target);
    } else {
      // Perform the paste from the clipboard
      for (let i = 0; i < this._clipboard.length; i++) {
        const section = this._clipboard[i];
        const sectionChildren = section.nestedChildren();

        // Determine parent section creation info
        const info = this.determineSectionInfo(
          section.type,
          section.getName(),
          target,
          { avoidOverwrite: true }
        );

        // Gets parent section contents (if allowed)
        let sectionContents = '';
        if (section.isType(EditorSectionType.Script)) {
          sectionContents = fs
            .readFileSync(section.resourceUri.fsPath)
            .toString();
        }

        // Increase the priority to keep the clipboard order
        info.position =
          info.position !== undefined ? info.position + i : undefined;

        // Create parent section
        let sectionParent = this.sectionCreate(info, {
          checkboxState: section.isLoaded(),
          collapsibleState: section.collapsibleState,
          contents: sectionContents,
        });

        // Create all children
        if (sectionParent) {
          sectionChildren.forEach((child) => {
            // Determine the relative path to the child
            let relativeUri = path.relative(
              section.resourceUri.fsPath,
              child.resourceUri.fsPath
            );

            // Create child info
            let childInfo: ControllerSectionInfo = {
              type: child.type,
              parent: sectionParent,
              uri: vscode.Uri.joinPath(sectionParent.resourceUri, relativeUri),
            };

            // Gets section contents (if valid)
            let childContents = '';
            if (child.isType(EditorSectionType.Script)) {
              childContents = fs
                .readFileSync(child.resourceUri.fsPath)
                .toString();
            }

            // Create child with the new parent instance
            this.sectionCreate(childInfo, {
              checkboxState: child.isLoaded(),
              collapsibleState: child.collapsibleState,
              contents: childContents,
            });
          });
        }
      }
    }

    // Determines if something was pasted or not
    let pasted = this._clipboard.length > 0;

    // Resets the clipboard after paste
    this._clipboard = [];

    return pasted;
  }

  /**
   * Returns the section instance that matches the URI path.
   *
   * If no section is found with the given URI path it will return ``undefined``.
   *
   * If no parent section is given, it will search for recursively inside the root section.
   * @param uri Section URI
   * @param parent Section parent
   */
  sectionFind(uri: vscode.Uri, parent?: EditorSectionBase) {
    // Determines target section
    const target = parent || this._root;

    // Search child section inside target
    return target.findChild((value) => {
      return value.isPathCaseCmp(uri);
    }, true);
  }

  /**
   * Determines the information for a new editor section using the given arguments.
   *
   * This method will use the current editor mode to determine the appropiate information.
   * @param type Editor section type
   * @param name Editor section name
   * @param target Target section
   * @param options Determine uri options
   * @returns Editor section information.
   */
  determineSectionInfo(
    type: EditorSectionType,
    name: string,
    target: EditorSectionBase,
    options?: ControllerDetermineUriOptions
  ): ControllerSectionInfo {
    // Editor section information
    let sectionParent: EditorSectionBase = target;
    let sectionPriority: number | undefined = undefined;

    // Determines real parent section
    if (options?.ignoreEditorMode || target === this._root) {
      // In case target is root, always treat it as a merge operation
      // to avoid files being created outside the tracked root folder
      sectionParent = target;
    } else {
      switch (this._editorMode) {
        case ControllerEditorMode.MERGE: {
          // Merge inside folder
          if (target.isType(EditorSectionType.Folder)) {
            sectionParent = target;
            break;
          }

          // Merge is not available for types that are not folders
          sectionParent = target.parent!;
          sectionPriority = sectionParent.getChildPos(target) + 1;
          break;
        }

        case ControllerEditorMode.MOVE: {
          // Always avoid merge operations
          sectionParent = target.parent!;
          sectionPriority = sectionParent.getChildPos(target) + 1;
          break;
        }
      }
    }

    // Determines new section uri using the parent reference
    const sectionUri = this.determineSectionUri(
      sectionParent.resourceUri,
      type,
      name,
      options
    );

    // Returns controller section info
    return {
      type: type,
      uri: sectionUri,
      parent: sectionParent,
      position: sectionPriority,
    };
  }

  /**
   * Determines the uri path based on the parent instance and the given type and name path.
   * @param parent Parent uri path
   * @param type Editor section type
   * @param name Editor section name path
   * @param options Options
   * @returns The formatted uri path
   */
  determineSectionUri(
    parent: vscode.Uri,
    type: EditorSectionType,
    name: string,
    options?: ControllerDetermineUriOptions
  ) {
    const section = path.parse(name);
    let uri: vscode.Uri;

    switch (type) {
      case EditorSectionType.Separator: {
        // Determines section URI
        uri = vscode.Uri.joinPath(
          parent,
          section.dir,
          EDITOR_SECTION_SEPARATOR
        );
        break;
      }
      case EditorSectionType.Folder: {
        // Use full basename so dotted folder names (e.g. "v1.2") are preserved
        const folder =
          section.base.length === 0 ? 'Untitled Folder' : section.base;

        // Determines section URI
        uri = vscode.Uri.joinPath(parent, section.dir, folder);

        // Process overwriting flag
        if (options?.avoidOverwrite) {
          let index = 1;
          while (fs.existsSync(uri.fsPath)) {
            // Re-creates URI path
            uri = vscode.Uri.joinPath(
              parent,
              section.dir,
              `${folder} (${index})`
            );

            // Next iteration
            index++;
          }
        }
        break;
      }
      case EditorSectionType.Script: {
        // Strip only `.rb` if present so dotted script names (e.g. "Core.v2") are preserved
        const baseName =
          section.ext.toLowerCase() === '.rb' ? section.name : section.base;
        const script = baseName.length === 0 ? 'Untitled Script' : baseName;

        // Determines section URI
        uri = vscode.Uri.joinPath(parent, section.dir, script.concat('.rb'));

        // Process overwriting flag
        if (options?.avoidOverwrite) {
          let index = 1;
          while (fs.existsSync(uri.fsPath)) {
            // Re-creates URI path
            uri = vscode.Uri.joinPath(
              parent,
              section.dir,
              `${script} (${index})`.concat('.rb')
            );

            // Next iteration
            index++;
          }
        }
        break;
      }
      default: {
        // Determines section URI
        uri = vscode.Uri.joinPath(
          parent,
          section.dir,
          (section.name || 'Untitled').concat(section.ext)
        );
        break;
      }
    }

    // Returns the final URI
    return uri;
  }

  /**
   * Determines the appropiate editor section type based on the given options.
   *
   * When ``sectionContents`` is valid, it will be assumed this section comes from a bundle file.
   *
   * Returns ``undefined`` if the type cannot be determined.
   * @param options Determine type options.
   * @returns The appropiate editor section type
   */
  determineSectionType(options: ControllerDetermineTypeOptions) {
    // Gets the section name
    const sectionName = path.basename(options.sectionPath);
    const sectionCode = options.sectionContents?.trim();

    // Determines section type
    if (sectionCode !== undefined) {
      // Section has code in it (comes from a bundle file)
      if (sectionCode === EDITOR_SECTION_FOLDER_CONTENTS) {
        return EditorSectionType.Folder;
      } else if (
        sectionCode.length === 0 &&
        (sectionName.length === 0 || sectionName === EDITOR_SECTION_SEPARATOR)
      ) {
        return EditorSectionType.Separator;
      } else {
        return EditorSectionType.Script;
      }
    } else {
      // Section has no code (may be a file system entry)
      // First, check if we are dealing with a separator since
      // they are not real files whatsoever
      if (
        sectionName.length === 0 ||
        sectionName === EDITOR_SECTION_SEPARATOR
      ) {
        return EditorSectionType.Separator;
      }

      // Checks others section types
      if (options.isReal) {
        if (fileutils.isRubyFile(options.sectionPath)) {
          return EditorSectionType.Script;
        } else if (fileutils.isFolder(options.sectionPath)) {
          return EditorSectionType.Folder;
        }
      } else {
        if (fileutils.isRubyFileLike(sectionName)) {
          return EditorSectionType.Script;
        } else if (fileutils.isFolderLike(sectionName)) {
          return EditorSectionType.Folder;
        }
      }
    }

    return undefined;
  }

  /**
   * Validates the given section name.
   *
   * It returns ``null`` if the given name is valid, otherwise a list (``RegExpMatchArray``) of matches.
   * @param name Item name
   * @returns Whether name is valid or not.
   */
  validateName(name: string) {
    let validation = name.match(BLACKLIST_REGEXP);

    // Validate for script names too if needed
    if (this._config?.determineNameValidation()) {
      const nameValidness = name.match(BLACKLIST_OPT_REGEXP);
      validation = validation || nameValidness;
    }

    return validation;
  }

  /**
   * Auxiliary method to get a list of unique parents from a list of sections.
   * @param sections List of sections
   */
  private _collectParents(sections: EditorSectionBase[]) {
    // Set of section UUIDs to filter out nested children
    const childrenIds = new Set<crypto.UUID>();

    // Collects every nested child UUID (recursively)
    for (const section of sections) {
      for (const child of section.nestedChildren()) {
        childrenIds.add(child.id);
      }
    }

    // Filters sections that are not a child
    return sections.filter((section) => !childrenIds.has(section.id));
  }

  /**
   * Restarts this instance based on the current attributes.
   */
  private _restart() {
    let scriptsFolderPath = this._config?.determineScriptsPath();

    // Checks scripts folder path validness
    if (!scriptsFolderPath) {
      return;
    }

    // Clears previous editor section root instance
    this._root.clear();
    this._root.rename(scriptsFolderPath);
    this._root.setCheckboxState(true);
    this._clipboard = [];

    // Updates load order file path
    this._loadOrderFilePath = vscode.Uri.joinPath(
      scriptsFolderPath,
      LOAD_ORDER_FILE_NAME
    );

    // Create scripts folder path if it does not exists
    fileutils.createFolder(scriptsFolderPath.fsPath, { recursive: true });

    // Reads the load order file
    this._readLoadOrder();

    // Scans the scripts directory for new files
    this._scan();

    // Saves load order after reading and scanning
    this._saveLoadOrder(this._root.nestedChildren());
  }

  /**
   * Scans the root directory recursively for new editor sections.
   *
   * This method scans the scripts folder for new entries that were not on the load order.
   *
   * This can happen if the extension is disabled and a new Ruby file (or a folder) was created.
   *
   * This method is not needed to be called again after the first scan, since the file watcher will be handling this on runtime.
   */
  private _scan() {
    // Scans root directory for ruby files or folders.
    let entries = fileutils
      .readDirectory(
        this._root.resourceUri.fsPath,
        {
          recursive: true,
        },
        (entries) => {
          return entries.filter(
            (entry) => fileutils.isFolder(entry) || fileutils.isRubyFile(entry)
          );
        }
      )
      .map((entry) => vscode.Uri.file(entry));

    for (let entry of entries) {
      // Checks if the section is already created
      if (this.sectionFind(entry)) {
        continue;
      }

      // Determines the type
      const sectionType = this.determineSectionType({
        sectionPath: entry.fsPath,
        isReal: true,
      });
      if (!sectionType) {
        continue;
      }

      // Creates section (inherits parent folder load state)
      this.sectionCreate({
        parent: this._root,
        type: sectionType,
        uri: entry,
      });
    }
  }

  /**
   * Reads the load order file to create editor sections.
   *
   * All valid lines will be inserted into the current root editor section if valid.
   *
   * If the load order file does not exists, it returns ``false``.
   * @returns Whether read operation was successful or not.
   */
  private _readLoadOrder() {
    // Checks load order value validness
    if (!this._loadOrderFilePath) {
      return false;
    }

    // Checks for load order file existence
    if (!fs.existsSync(this._loadOrderFilePath.fsPath)) {
      return false;
    }

    // Gets all entries from the load order
    let lines = fs
      .readFileSync(this._loadOrderFilePath.fsPath, {
        flag: 'r',
        encoding: 'utf8',
      })
      .split('\n');

    for (let line of lines) {
      // Removes trailing and leading whitespaces.
      let entry = line.trim();

      // Skips empty lines and header/comment lines.
      if (
        entry.length === 0 ||
        entry.startsWith(LOAD_ORDER_COMMENT_CHARACTER)
      ) {
        continue;
      }

      // Gets whether section is skipped or not (checkbox is enabled/disabled)
      let sectionEnabled = !entry.startsWith(EDITOR_SECTION_SKIPPED_CHARACTER);

      // Gets the correct uri path based on the enable status.
      let sectionName = sectionEnabled
        ? entry
        : entry.slice(EDITOR_SECTION_SKIPPED_CHARACTER.length);

      if (sectionName.trim().length === 0) {
        continue;
      }

      // Normalize section name relative path with the user OS platform
      sectionName = fileutils.normalize(sectionName, process.platform);

      // Process section path
      let sectionPath = vscode.Uri.joinPath(
        this._root.resourceUri,
        sectionName
      );

      // Determine type
      const sectionType = this.determineSectionType({
        sectionPath: sectionPath.fsPath,
        isReal: true,
      });
      if (!sectionType) {
        continue;
      }

      // Child creation
      switch (sectionType) {
        case EditorSectionType.Separator: {
          this.sectionCreate({
            parent: this._root,
            type: sectionType,
            uri: sectionPath,
          });
          break;
        }

        case EditorSectionType.Folder:
        case EditorSectionType.Script: {
          // Create editor section
          this.sectionCreate(
            {
              parent: this._root,
              type: sectionType,
              uri: sectionPath,
            },
            { checkboxState: sectionEnabled }
          );
          break;
        }
      }
    }
    return true;
  }

  /**
   * Saves all given sections into the load order file, overwriting it.
   *
   * This method creates the load order file if it does not exists.
   *
   * If no section is given it just creates an empty load order file.
   * @param sections List of editor sections.
   * @returns Whether the save operation was successful or not.
   */
  private _saveLoadOrder(sections?: EditorSectionBase[]): boolean {
    // Checks if the path to the load order is valid
    if (!this._loadOrderFilePath) {
      return false;
    }

    // Creates the file if it does not exists
    let fd = fs.openSync(this._loadOrderFilePath.fsPath, 'w');
    let eol = this._config?.determineFileEOL() || '\n';

    // Write auto-generated file warning header
    for (const headerLine of LOAD_ORDER_HEADER_LINES) {
      fs.writeSync(fd, `${headerLine}${eol}`);
    }
    fs.writeSync(fd, eol);

    // Write all of the given sections
    for (const section of sections || []) {
      // Gets relative entry
      let entry = this._root.relative(section.resourceUri);

      // Normalize entry path to ensure consistency in the load order file
      entry = fileutils.normalize(entry, 'linux');

      // Adds checkbox status
      entry = section.isLoaded()
        ? entry
        : EDITOR_SECTION_SKIPPED_CHARACTER.concat(entry);

      // Writes entry to the load order
      fs.writeSync(fd, `${entry}${eol}`);
    }

    // Close file
    fs.closeSync(fd);
    return true;
  }

  /**
   * Checks if the given script section corresponds to the extension's loader script.
   * @param scriptSection Script section
   * @returns Whether it is the script loader or not.
   */
  private _isExtensionLoader(scriptSection: number) {
    return scriptSection === LOADER_SCRIPT_SECTION;
  }

  /**
   * Checks the RPG Maker bundle file for any valid scripts left.
   *
   * This method ignores the script loader that this extension creates.
   *
   * Returns true if there are scripts in the bundle file that were not extracted previously.
   * @param bundle Bundle (marshalized)
   * @returns Whether extraction is valid or not.
   */
  private _checkValidExtraction(bundle: any[][]): boolean {
    // Checks if it exists at least a valid script in the bundle array that is not the loader
    return bundle.some((script) => {
      let section = script[0];

      if (this._isExtensionLoader(section)) {
        return false;
      } else if (typeof section === 'number') {
        return true;
      }
      return false;
    });
  }

  /**
   * Reads the RPG Maker bundle file from the given path and marshalizes it.
   *
   * It returns the bundle data converted.
   *
   * This function may throw exceptions if the file does not exists.
   * @param bundleFile Bundle file absolute path
   * @returns The bundle data
   * @throws An error if ``bundleFile`` cannot be read/processed.
   */
  private _readBundleFile(bundleFile: string): any[][] {
    let output: any[][] = [];

    // Read binary data (may throw an error)
    let bundleContents = fs.readFileSync(bundleFile);

    // Marshalizes the bundle file contents
    let bundleMarshalized = marshal.load(bundleContents, {
      string: 'binary',
    }) as Array<Array<any>>;

    for (let i = 0; i < bundleMarshalized.length; i++) {
      output[i] = [];
      output[i][0] = bundleMarshalized[i][0];
      output[i][1] = this._textDecoder.decode(bundleMarshalized[i][1]);
      output[i][2] = zlib.inflateSync(bundleMarshalized[i][2]).toString('utf8');
    }
    return output;
  }

  /**
   * Builds a standard multi-section RPG Maker bundle preserving tree hierarchy.
   * @param sections List of editor sections.
   * @returns Unserialized RPG Maker bundle array.
   */
  private _buildStandardBundle(
    sections: readonly EditorSectionBase[]
  ): any[][] {
    const usedIds: number[] = [];
    const bundle: any[][] = [];

    sections.forEach((section, index) => {
      const id = this._generateScriptId(usedIds);
      const name = this._root.relative(section.resourceUri);
      const code = section.isType(EditorSectionType.Script)
        ? fs.readFileSync(section.resourceUri.fsPath, { encoding: 'utf8' })
        : section.isType(EditorSectionType.Folder)
          ? EDITOR_SECTION_FOLDER_CONTENTS
          : '';

      bundle[index] = [
        id,
        name,
        zlib.deflateSync(code, {
          level: zlib.constants.Z_BEST_COMPRESSION,
          finishFlush: zlib.constants.Z_FINISH,
        }),
      ];

      usedIds.push(id);
    });

    return bundle;
  }

  /**
   * Concatenates all script sections in order and transforms them according to
   * `obfuscation` (`MERGE`, `ENCODED`, or `CUSTOM`).
   *
   * Folders and separators are omitted, UTF-8 BOMs and per-file magic encoding
   * comments are stripped, and any standalone `__END__` section in an individual
   * script is truncated so it does not swallow subsequent scripts.
   * @param sections List of editor sections.
   * @param scriptName Script name embedded in encoded eval metadata.
   * @param obfuscation Obfuscation mode (`MERGE`, `ENCODED`, or `CUSTOM`).
   * @param customOptions Optional custom command and cancellation token.
   * @returns Final Ruby source string.
   */
  private async _buildObfuscatedCode(
    sections: readonly EditorSectionBase[],
    scriptName: string,
    obfuscation: CompileObfuscation,
    customOptions?: {
      customCommand?: string[];
      cancellationToken?: vscode.CancellationToken;
    }
  ): Promise<string> {
    logger.logInfo(
      `Merging scripts into "${scriptName}" (mode: ${obfuscation})...`
    );

    const chunks: string[] = [];
    for (const section of sections) {
      if (!section.isType(EditorSectionType.Script)) {
        continue;
      }

      let code = fs.readFileSync(section.resourceUri.fsPath, {
        encoding: 'utf8',
      });

      // Strip UTF-8 BOM if present so concatenation never introduces mid-file syntax errors
      if (code.charCodeAt(0) === 0xfeff) {
        code = code.slice(1);
      }

      // Truncate at standalone __END__ marker so subsequent scripts are still evaluated
      const endMatch = RUBY_END_MARKER_REGEXP.exec(code);
      if (endMatch) {
        code = code.slice(0, endMatch.index);
      }

      // Strip leading Ruby magic encoding comment lines from individual files
      const lines = code.split(/\r?\n/);
      while (
        lines.length > 0 &&
        RUBY_ENCODING_COMMENT_REGEXP.test(lines[0].trim())
      ) {
        lines.shift();
      }
      code = lines.join('\n').trimEnd();

      if (code.length > 0) {
        chunks.push(code);
      }
    }

    let mergedCode = chunks.join('\n\n');
    if (mergedCode.length > 0) {
      mergedCode += '\n';
    }
    mergedCode = this._formatScriptCode(mergedCode);

    if (obfuscation === CompileObfuscation.ENCODED) {
      return this._wrapEncodedRuby(mergedCode, scriptName);
    }
    if (obfuscation === CompileObfuscation.CUSTOM) {
      return await this._runCustomObfuscator(
        mergedCode,
        customOptions?.customCommand ?? [],
        customOptions?.cancellationToken
      );
    }
    return mergedCode;
  }

  /**
   * Builds a single-entry RPG Maker bundle by concatenating and optionally
   * obfuscating all script sections in order.
   * @param sections List of editor sections.
   * @param scriptName Section name for the single merged entry.
   * @param obfuscation Obfuscation mode (`MERGE`, `ENCODED`, or `CUSTOM`).
   * @param customOptions Optional custom command and cancellation token.
   * @returns Single-entry unserialized RPG Maker bundle array.
   */
  private async _buildMergedBundle(
    sections: readonly EditorSectionBase[],
    scriptName: string,
    obfuscation: CompileObfuscation,
    customOptions?: {
      customCommand?: string[];
      cancellationToken?: vscode.CancellationToken;
    }
  ): Promise<any[][]> {
    const finalCode = await this._buildObfuscatedCode(
      sections,
      scriptName,
      obfuscation,
      customOptions
    );

    const id = this._generateScriptId([]);
    return [
      [
        id,
        scriptName,
        zlib.deflateSync(finalCode, {
          level: zlib.constants.Z_BEST_COMPRESSION,
          finishFlush: zlib.constants.Z_FINISH,
        }),
      ],
    ];
  }

  /**
   * Executes an external custom obfuscation command on the merged Ruby source
   * using temporary `${input}` and `${output}` files.
   *
   * Requires a trusted VS Code workspace to prevent untrusted repositories from
   * executing arbitrary commands.
   * @param mergedCode Merged Ruby source code.
   * @param commandTemplate Command template array.
   * @param cancellationToken Optional cancellation token.
   * @returns Transformed Ruby code read from `${output}`.
   */
  private async _runCustomObfuscator(
    mergedCode: string,
    commandTemplate: readonly string[],
    cancellationToken?: vscode.CancellationToken
  ): Promise<string> {
    if (!vscode.workspace.isTrusted) {
      throw new Error(
        'Custom obfuscation commands can only be executed in a trusted workspace.'
      );
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgss-obf-'));
    const inputPath = path.join(tmpDir, 'input.rb');
    const outputPath = path.join(tmpDir, 'output.rb');
    const cwd =
      this._config?.projectFolderPath?.fsPath || this._root.resourceUri.fsPath;

    try {
      fs.writeFileSync(inputPath, mergedCode, { encoding: 'utf8' });

      const expanded = expandObfuscationCommand(commandTemplate, {
        input: inputPath,
        output: outputPath,
        cwd,
      });
      const [bin, ...args] = expanded;

      logger.logInfo(
        `Running custom obfuscation command: "${bin}" with args: ${JSON.stringify(args)}`
      );

      await new Promise<void>((resolve, reject) => {
        const child = cp.spawn(bin, args, {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stderr = '';
        let stdout = '';
        let settled = false;
        let cancelled = false;

        const finish = (err?: Error) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          cancelDisposable?.dispose();
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        };

        const timer = setTimeout(() => {
          child.kill();
          finish(
            new Error(
              `Custom obfuscation command timed out after ${CUSTOM_OBFUSCATION_TIMEOUT_MS / 1000}s.`
            )
          );
        }, CUSTOM_OBFUSCATION_TIMEOUT_MS);

        const cancelDisposable = cancellationToken?.onCancellationRequested(
          () => {
            cancelled = true;
            child.kill();
            finish(new Error('Custom obfuscation command was cancelled.'));
          }
        );

        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
        });

        child.stderr?.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });

        child.once('error', (err: Error) => {
          finish(
            new Error(
              `Failed to start custom obfuscation command "${bin}": ${err.message}`
            )
          );
        });

        child.once('close', (code: number | null) => {
          if (cancelled) {
            return;
          }
          if (stdout.trim().length > 0) {
            logger.logInfo(`Custom obfuscator stdout:\n${stdout.trimEnd()}`);
          }
          if (code !== 0) {
            if (stderr.trim().length > 0) {
              logger.logError(`Custom obfuscator stderr:\n${stderr.trimEnd()}`);
            }
            finish(
              new Error(`Custom obfuscation command exited with code ${code}.`)
            );
            return;
          }
          if (stderr.trim().length > 0) {
            logger.logWarning(`Custom obfuscator stderr:\n${stderr.trimEnd()}`);
          }
          finish();
        });
      });

      if (!fs.existsSync(outputPath)) {
        throw new Error(
          `Custom obfuscation command succeeded but did not create output file "${outputPath}".`
        );
      }

      const transformed = fs.readFileSync(outputPath, { encoding: 'utf8' });
      if (transformed.trim().length === 0) {
        throw new Error(
          'Custom obfuscation command produced an empty output file.'
        );
      }

      return transformed;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  /**
   * Compresses and XOR-encodes Ruby source code with a random 32-byte key into a
   * self-contained decoder stub compatible with Ruby 1.8 (RGSS1/2), 1.9 (RGSS3), and 3.x (MKXP-Z).
   * @param code Merged Ruby source code.
   * @param scriptName Virtual script name passed to `eval`.
   * @returns Self-contained Ruby stub string.
   */
  private _wrapEncodedRuby(code: string, scriptName: string): string {
    const key = crypto.randomBytes(32);
    const compressed = zlib.deflateSync(Buffer.from(code, 'utf8'), {
      level: zlib.constants.Z_BEST_COMPRESSION,
      finishFlush: zlib.constants.Z_FINISH,
    });

    const xored = Buffer.allocUnsafe(compressed.length);
    for (let i = 0; i < compressed.length; i++) {
      xored[i] = compressed[i] ^ key[i % key.length];
    }

    const keyB64 = key.toString('base64');
    const dataB64 = xored.toString('base64');
    const safeName = JSON.stringify(scriptName);

    return [
      'eval(proc {',
      `  _k = "${keyB64}".unpack("m")[0].unpack("C*")`,
      `  _d = "${dataB64}".unpack("m")[0].unpack("C*")`,
      '  _l = _k.length',
      '  _i = 0',
      '  while _i < _d.length',
      '    _d[_i] ^= _k[_i % _l]',
      '    _i += 1',
      '  end',
      '  _s = Zlib::Inflate.inflate(_d.pack("C*"))',
      '  _s.force_encoding("UTF-8") if _s.respond_to?(:force_encoding)',
      '  _s',
      `}.call, TOPLEVEL_BINDING, ${safeName}, 1)`,
      '',
    ].join('\n');
  }

  /**
   * Gets the code of the script loader script.
   *
   * The script code body will be completed with the given ``config`` configuration instance.
   * @param config Script configuration.
   * @returns Loader script code
   */
  private _scriptLoaderCode(config: LoaderScriptConfig): string {
    return `#==============================================================================
# ** ${config.scriptName}
#------------------------------------------------------------------------------
# Version: 1.8.0
# Author: SnowSzn
# Github: https://github.com/SnowSzn/
# VSCode extension: https://github.com/SnowSzn/rgss-script-editor
#------------------------------------------------------------------------------
# This script is used to load all external script files from the scripts folder
# that was created using the VSCode extension.
#
# You don't have to modify anything here, the extension automatically creates
# this script after the extraction process is done successfully.
#
# Keep in mind that you shouldn't move or rename neither the scripts folder nor
# the load order TXT file used to load the scripts, since they are used to load
# all scripts files, otherwise this script won't know where to look for scripts.
#
# If for some reason, you want to move the scripts folder to another location
# and you have already extracted the scripts to the default path, you should
# follow these steps:
#   1. Move the scripts folder to the desired location.
#
#   2. Go to the VSCode extension settings and modify the scripts folder path
#     - This option ID is: 'rgss-script-editor.external.scriptsFolder'
#   This is important, since if you don't do it properly, the extension will
#   be working with the same path as before.
#   The extension will automatically open the folder again with the new path.
#
#   3. Change this script's target folder location.
#   You must change the location where this script will look for script files.
#   You can do this in two ways:
#     - Changing the "SCRIPTS_PATH" value here in the ScriptLoaderConfiguration
#       module.
#     - Using the VSCode extension to re-create the script loader bundle file.
#       The command is: "Create Script Loader Bundle File"
#
# In case you accidentally deleted the scripts folder, you can recover use the
# backup file that was created before the extraction process was initialized
# though you will lose all the progress made that you may have done.
#==============================================================================

#
# VSCode Extension configuration.
#
# This configuration module is generated by the VSCode extension.
#
# You don't have to modify anything here manually, this script will be
# recreated automatically if a setting in the VSCode extension is changed.
#
module ScriptLoaderConfiguration
  #
  # Path to the preload Ruby scripts folder or file inside the game project's folder.
  #
  # The script loader will preload these scripts before loading the main scripts:
  #   1. If it points to a .rb file, loads that file directly.
  #   2. If it points to a folder with a load_order.txt file, loads scripts in that order.
  #   3. If it points to a folder without load_order.txt, loads all *.rb files alphabetically.
  #
  # If the path is empty, missing, or has no valid Ruby scripts, nothing is preloaded.
  #
  PRELOAD_PATH = '${config.preloadFolder}'

  #
  # Path to the scripts folder inside the game project's folder.
  #
  # This folder must contain the script files you work with in VSCode.
  #
  # Note: The load order file is expected to exist inside this folder!
  #
  SCRIPTS_PATH = '${config.scriptsFolder}'

  #
  # Path to the log file created when the game crashes.
  #
  # The extension uses this file to get information about the exception.
  #
  ERROR_FILE_PATH = '${config.errorFilePath}'

  #
  # Path to the log file used by the script loader to log info.
  #
  # This file is useful for XP and VX which does not have a console.
  #
  LOG_FILE_PATH = '${config.logFilePath}'

  #
  # Enables/disables logging.
  #
  LOGGING = ${config.logging}
end

###############################################################################
#   DO NOT MODIFY ANYTHING BELOW THIS IF YOU DO NOT KNOW WHAT YOU ARE DOING   #
#   DO NOT MODIFY ANYTHING BELOW THIS IF YOU DO NOT KNOW WHAT YOU ARE DOING   #
#   DO NOT MODIFY ANYTHING BELOW THIS IF YOU DO NOT KNOW WHAT YOU ARE DOING   #
###############################################################################

###############################################################################
#   BACK UP YOUR CHANGES, THIS SCRIPT IS SUBJECT TO CHANGE BETWEEN UPDATES    #
#   BACK UP YOUR CHANGES, THIS SCRIPT IS SUBJECT TO CHANGE BETWEEN UPDATES    #
#   BACK UP YOUR CHANGES, THIS SCRIPT IS SUBJECT TO CHANGE BETWEEN UPDATES    #
###############################################################################

#
# Script loader.
#
module ScriptLoader
  include ScriptLoaderConfiguration

  # Script loader error message.
  LOAD_ERROR_MSG = "If you are reading this it's because something went " \\
  "horribly wrong when loading scripts.\\n\\nThe game couldn't load any " \\
  "script so the game will stop after closing this message instantly.\\n\\n" \\
  "Check the load order to make sure scripts in there exist!"

  # Standard null output on Windows systems.
  NULL_OUTPUT_WIN = "NUL"

  #
  # Reset script loader.
  #
  class ResetLoader < StandardError; end

  #
  # Checks if the platform is MKXP or MKXP-Z
  #
  # @return [Boolean]
  #
  def self.mkxp?
    $MKXP
  end

  #
  # Checks if the platform is Windows-like
  #
  # @return [Boolean]
  #
  def self.windows?
    (/mswin|mingw|cygwin/ =~ RUBY_PLATFORM) != nil
  end

  #
  # Checks if the platform is Unix-like
  #
  # @return [Boolean]
  #
  def self.unix?
    (/linux|darwin/ =~ RUBY_PLATFORM) != nil
  end

  #
  # Checks if the project's version is RGSS1.
  #
  # @return [Boolean] Project is RGSS1.
  #
  def self.rgss1?
    File.file?("Data/Scripts.rxdata")
  end

  #
  # Checks if the project's version is RGSS2.
  #
  # @return [Boolean] Project is RGSS2.
  #
  def self.rgss2?
    File.file?("Data/Scripts.rvdata")
  end

  #
  # Checks if the project's version is RGSS3.
  #
  # @return [Boolean] Project is RGSS3.
  #
  def self.rgss3?
    File.file?("Data/Scripts.rvdata2")
  end

  #
  # Checks if the game is currently running in test mode.
  #
  # @return [Boolean] Test mode.
  #
  def self.test?
    $DEBUG || $TEST || $BTEST
  end

  #
  # Checks if the game is currently running under the VS Code debugger.
  #
  # @return [Boolean] Debug mode.
  #
  def self.debug_mode?
    mkxp? && defined?(RGSSDebugAgent) ? true : false
  end

  #
  # Checks if the given OS signal is supported by the current Ruby runtime.
  #
  # @param signal [String] Signal name (e.g. "HUP").
  #
  # @return [Boolean] Signal is supported.
  #
  def self.signal_supported?(signal)
    defined?(Signal) && Signal.list.key?(signal)
  end

  #
  # Configures OS signal handlers for MKXP/MKXP-Z on Unix-like systems so
  # termination signals (SIGHUP, SIGTERM) exit immediately at the OS level
  # instead of raising uncaught Ruby SignalException dialogs.
  #
  def self.setup_signal_handlers
    return unless mkxp? && unix?
    %w[HUP TERM].each do |sig|
      next unless signal_supported?(sig)
      begin
        Signal.trap(sig, 'SYSTEM_DEFAULT')
      rescue ArgumentError
        # Signal cannot be trapped on this runtime
      end
    end
  end

  #
  # Checks if the given string (str) starts with the specified substring.
  #
  # @param str [String] String.
  # @param substr [String] Substring.
  #
  # @return [Boolean] String starts with substring.
  #
  def self.starts_with?(str, substr)
    return !(str =~ /^#{Regexp.escape(substr)}/).nil?
  end

  #
  # Checks if the given entry is a valid entry to load.
  #
  # Used to process entries from a load order file.
  #
  # @param entry [String] Load order entry.
  #
  # @return [Boolean] Entry validness.
  #
  def self.valid_entry?(entry)
    return false unless entry.is_a?(String)
    return false unless File.extname(entry).downcase == '.rb'
    return false if starts_with?(entry, '${config.skipCharacter}')
    return false if starts_with?(entry, '${config.commentCharacter}')
    true
  end

  #
  # Bootstraps the external Ruby debug agent when launched from a VS Code
  # debug session on MKXP/MKXP-Z. Does nothing during normal game runs.
  # If launched in debug mode on a vanilla RGSS executable, writes the
  # unsupported runtime marker so VS Code can notify the user immediately.
  #
  def self.start_debugger
    return unless ENV['RGSS_DEBUG_SESSION']
    unless mkxp?
      marker = ENV['RGSS_DEBUG_UNSUPPORTED']
      if marker && !marker.empty?
        begin
          create_dir(File.dirname(marker))
          File.open(marker, 'wb') { |f| f.write('unsupported') }
        rescue
          nil
        end
      end
      return
    end
    agent_path = ENV['RGSS_DEBUG_AGENT']
    return unless agent_path && File.file?(agent_path)
    eval_script(File.read(agent_path), agent_path)
    RGSSDebugAgent.start if defined?(RGSSDebugAgent)
  end

  #
  # Loader run logic
  #
  def self.run
    begin
      setup_signal_handlers
      ensure_file_descriptor_validness
      start_debugger
      File.delete(LOG_FILE_PATH) if LOGGING && File.file?(LOG_FILE_PATH)

      # Start-up
      log("Running script loader...")
      log("Preload path is: '#{PRELOAD_PATH}'")
      log("Scripts folder path is: '#{SCRIPTS_PATH}'")
      log("Game error log file path is: '#{ERROR_FILE_PATH}'")
      log("Loader log file path is: '#{LOG_FILE_PATH}'")
      log("Loader logging: #{LOGGING}")
      log("Game debug mode: #{debug_mode?}")
      @scripts = 0
      @scripts_preload = 0

      # Preload scripts
      log('Preloading scripts...')
      if PRELOAD_PATH && !PRELOAD_PATH.empty?
        if File.file?(PRELOAD_PATH)
          if File.extname(PRELOAD_PATH).downcase == '.rb'
            log("Preload path points to a Ruby script file")
            @scripts_preload = load_scripts(PRELOAD_PATH)
          else
            log("Skipping preload file (not a Ruby script): '#{PRELOAD_PATH}'")
          end
        elsif File.directory?(PRELOAD_PATH)
          preload_order_path = File.join(PRELOAD_PATH, '${config.loadOrderFileName}')
          if File.file?(preload_order_path)
            log("Preload path is a folder with a load order file")
            @scripts_preload = load_scripts(preload_order_path)
          else
            log("Preload path is a folder without a load order file; loading *.rb scripts")
            @scripts_preload = load_directory_scripts(PRELOAD_PATH)
          end
        else
          log("There are not scripts to preload!")
        end
      else
        log("There are not scripts to preload!")
      end

      # Load scripts
      log('Loading scripts...')
      load_order_path = File.join(SCRIPTS_PATH, '${config.loadOrderFileName}')
      if File.file?(load_order_path)
        @scripts = load_scripts(load_order_path)
      else
        log("There are not scripts to load!")
      end
    rescue ResetLoader
      log("Restarting script loader...")
      retry
    rescue => e
      RGSSDebugAgent.on_uncaught_exception(e) if defined?(RGSSDebugAgent)

      # Creates the error log file directory
      create_dir(File.dirname(ERROR_FILE_PATH))

      # Notifies VSCode extension of the error
      File.open(ERROR_FILE_PATH, 'wb') do |file|
        file.write(process_exception(e))
      end

      # Raises again the exception to kill the process
      raise
    end

    # Post-run
    if @scripts_preload == 0 && @scripts == 0
      raise StandardError.new(LOAD_ERROR_MSG)
    end
  end

  #
  # Loads all Ruby (*.rb) script files directly inside a directory,
  # sorted alphabetically (case-insensitive).
  #
  # @param dir_path [String] Directory path.
  #
  # @return [Integer] Scripts loaded.
  #
  def self.load_directory_scripts(dir_path)
    return 0 unless File.directory?(dir_path)

    loaded = 0
    entries = Dir.entries(dir_path).sort_by { |name| name.downcase }
    entries.each do |name|
      next if name == '.' || name == '..'
      next unless File.extname(name).downcase == '.rb'

      script_path = File.expand_path(name, dir_path)
      next unless File.file?(script_path)

      log("Loading script: '#{name}'")
      script_contents = File.read(script_path)
      eval_script(script_contents, script_path)
      loaded += 1
    end
    loaded
  end

  #
  # Loads all scripts from a load order file.
  #
  # Path can be a loose Ruby script file.
  #
  # @param path [String] Load order or Ruby script file path.
  #
  # @return [Integer] Scripts loaded.
  #
  def self.load_scripts(path)
    return 0 unless File.file?(path)

    file_name = File.basename(path)
    file_dir = File.dirname(path)
    loaded = 0

    # Loads all scripts or loose script.
    if file_name == '${config.loadOrderFileName}'
      log("Loading scripts using load order: '#{path}'")
      load_order = File.read(path).split("\\n")
      load_order.each do |entry|
        next if starts_with?(entry, '${config.commentCharacter}')

        unless valid_entry?(entry)
          log("Skipping: '#{entry}'")
          next
        end

        script_path = File.expand_path(entry.chomp, file_dir)
        unless File.file?(script_path)
          log("Cannot load: '#{entry}' it is either missing or not a file.")
          next
        end

        log("Loading script: '#{entry}'")
        script_contents = File.read(script_path)
        eval_script(script_contents, script_path)
        loaded += 1
      end
    else
      script_path = File.expand_path(path)
      log("Loading loose script file: '#{path}'")
      script_contents = File.read(script_path)
      eval_script(script_contents, script_path)
      loaded += 1
    end
    loaded
  end

  #
  # Evaluates the script contents into the game.
  #
  # @param string [String] Script contents
  # @param filename [String] Script file name
  # @param lineno [Integer] Script line
  #
  def self.eval_script(string, filename, lineno = 1)
    Kernel.eval(string, TOPLEVEL_BINDING, filename, lineno)
  end

  #
  # Parses the given exception into a string.
  #
  # VSCode extension can interpret a hash with the following information:
  #   - type: Exception type.
  #   - mesg: Exception message.
  #   - back: Exception backtrace array.
  #
  # @param exception [Exception] Exception instance.
  #
  # @return [String] Exception stringified.
  #
  def self.process_exception(exception)
    Marshal.dump({
      :type => "#{exception.class.name}",
      :mesg => "#{exception.message}",
      :back => exception.backtrace
    })
  end

  #
  # Ensures file descriptor validness to avoid Errno::EBADF errors
  #
  # Sometimes when the process is spawned it raises the following error:
  # Errno::EBADF - Bad file descriptor - <STDOUT> error.
  # This error happens when trying to write to the standard output
  # when running a game made in RPG Maker VX Ace (RGSS3) based on my tests.
  #
  # The only solution that I have found is to force reopening
  # the IO object to the Windows console output (works on Windows and Wine).
  #
  # MKXP/MKXP-Z handles standard file descriptors natively, so it is skipped.
  #
  # In case reopening fails, it is redirected to the null output
  # so it avoids crashes when using $stdout or $stderr.
  #
  def self.ensure_file_descriptor_validness
    return unless rgss3? && !mkxp?
    begin
      $stdout.reopen("CONOUT$")
      $stderr.reopen("CONOUT$")
    rescue
      $stdout.reopen(NULL_OUTPUT_WIN, 'a')
      $stderr.reopen(NULL_OUTPUT_WIN, 'a')
    end
  end

  #
  # Creates a new directory and all subfolders needed
  #
  def self.create_dir(directory)
    path = directory.to_s.split(File::SEPARATOR)
    path.size.times do |i|
      dir = path[0..i].join(File::SEPARATOR)
      Dir.mkdir(dir) unless File.directory?(dir)
    end
  end

  #
  # Gets the number of scripts that were preloaded.
  #
  # @return [Integer] Number of scripts.
  #
  def self.preloaded_scripts
    @scripts_preload
  end

  #
  # Gets the number of scripts that were loaded.
  #
  # @return [Integer] Number of scripts.
  #
  def self.loaded_scripts
    @scripts
  end

  #
  # Logs the message.
  #
  # Logging is deactivated in RGSS1 and RGSS2 to avoid message box spam.
  #
  # @param message [String] Message.
  #
  def self.log(message)
    msg = "[RGSS Script Editor Loader] #{message}\\n"
    File.open(LOG_FILE_PATH, 'a') { |f| f.write(msg) } if LOGGING
    print msg if rgss3?
  end
end

# Start loader processing
ScriptLoader.run
`;
  }

  /**
   * Generates a random number to be used as a script section ID for RPG Maker.
   *
   * This method makes sure to always generate a number below {@link RPG_MAKER_SECTION_MAX_VAL} value.
   *
   * The generated ID won't be any of the given list of sections IDs.
   * @param usedIds List of sections IDs
   * @returns A valid section
   */
  private _generateScriptId(usedIds: number[]): number {
    let section = 0;
    do {
      section = Math.floor(Math.random() * RPG_MAKER_SECTION_MAX_VAL);
    } while (usedIds.includes(section));
    return section;
  }

  /**
   * Formats the script code body to ensure compatibility with the extension.
   * @param scriptCode Script code body
   * @returns The script code processed.
   */
  private _formatScriptCode(scriptCode: string): string {
    let script = '';
    if (
      this._config?.configInsertEncodingComment() &&
      !scriptCode.startsWith('# encoding: utf-8')
    ) {
      let eol = this._config?.determineFileEOL() || '\n';
      script = `# encoding: utf-8${eol}${scriptCode}`;
    } else {
      script = scriptCode;
    }
    return script;
  }

  /**
   * Process the section path to remove invalid characters.
   *
   * This method should be used to process entries extracted from a RPG Maker bundle file.
   * @param sectionPath Section path
   */
  private _processScriptPath(sectionPath: string) {
    // Gets path info
    const info = path.parse(sectionPath.trim());

    // Process section directory
    let sectionDir = info.dir
      .split(SEPARATORS)
      .map((token) => {
        return this._removeInvalidCharacters(token);
      })
      .join(path.sep);

    // Process section file name
    let sectionName = this._removeInvalidCharacters(info.name);
    if (info.name === EDITOR_SECTION_SEPARATOR) {
      sectionName = EDITOR_SECTION_SEPARATOR;
    }

    // Determines the final path
    const section = path.join(sectionDir, sectionName.concat(info.ext));

    // Returns the processed path
    return section === '.' ? '' : section;
  }

  /**
   * Removes any invalid characters from the given string and returns it.
   *
   * It also removes any leading and trailing white space and line terminator characters.
   *
   * This function makes sure it does not have invalid characters for the OS and the extension.
   * @param item Item
   * @returns The processed item
   */
  private _removeInvalidCharacters(item: string): string {
    // Removes any trailing whitespaces left
    let processed = item.trim();

    // Removes blacklist characters
    processed = processed.replaceAll(BLACKLIST_REGEXP, '');

    // Removes name invalid characters if needed
    if (this._config?.determineNameValidation()) {
      processed = processed.replaceAll(BLACKLIST_OPT_REGEXP, '');
    }

    return processed;
  }
}
