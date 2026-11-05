/* global Zotero, ZoteroMCP, IOUtils, PathUtils */

// Zotero's "Export Library…" / "Export Collection…" without the two dialogs: the agent picks
// the format and its options up front (the same list Zotero's export window shows, including
// Better BibTeX's translators) and a target folder instead of the file picker.
ZoteroMCP.Exporter = (function () {
	const { ToolError, Lib, Util } = ZoteroMCP;
	const CACHE_MS = 30 * 1000;

	// Labels as the export window shows them; anything else falls back to Zotero's strings or the raw name
	const OPTION_LABELS = {
		exportNotes: "Export Notes",
		exportFileData: "Export Files (writes a folder with the file and a files/ subfolder)",
		includeAnnotations: "Include Annotations (only with exportFileData)",
		useJournalAbbreviation: "Use Journal Abbreviation",
		exportCharset: "Character Encoding",
		keepUpdated: "Keep updated (Better BibTeX re-exports the file whenever the library changes)",
		worker: "Export in the background (Better BibTeX)",
		biblatexAPA: "BibLaTeX APA style (Better BibTeX)",
		biblatexChicago: "BibLaTeX Chicago style (Better BibTeX)",
		includeAppLinks: "Include Zotero links"
	};

	let cache = null;

	function optionLabel(name) {
		if (OPTION_LABELS[name]) {
			return OPTION_LABELS[name];
		}
		try {
			const label = Zotero.getString("exportOptions." + name);
			if (label && label !== "exportOptions." + name) {
				return label;
			}
		}
		catch (e) {
			// No Zotero string for it
		}
		return name;
	}

	function describeTranslator(t) {
		const defaults = Object.assign({}, t.displayOptions || {});
		// The export window adds "Include Annotations" next to "Export Files"
		if ("exportFileData" in defaults) {
			defaults.includeAnnotations = false;
		}
		return {
			id: t.translatorID,
			label: t.label,
			extension: t.target || "",
			options: Object.entries(defaults).map(([name, value]) => ({
				name,
				label: optionLabel(name),
				type: typeof value,
				default: value
			}))
		};
	}

	/**
	 * Export formats as Zotero's export window lists them (note-only translators excluded)
	 */
	async function formats({ fresh = false } = {}) {
		if (!fresh && cache && Date.now() - cache.at < CACHE_MS) {
			return cache.formats;
		}
		const translators = await new Zotero.Translate.Export().getTranslators();
		const list = translators
			.filter(t => !(t.configOptions && t.configOptions.noteTranslator))
			.map(describeTranslator)
			.sort((a, b) => Zotero.localeCompare(a.label, b.label));
		cache = { at: Date.now(), formats: list };
		return list;
	}

	// One line per format, for the export_library tool definition
	async function summary() {
		try {
			const list = await formats();
			return list.map((f) => {
				const opts = f.options.map(o => `${o.name}=${JSON.stringify(o.default)}`).join(", ");
				return `${f.label} (.${f.extension || "no extension"})${opts ? ": " + opts : ""}`;
			}).join("; ");
		}
		catch (e) {
			return "";
		}
	}

	async function resolveFormat(ref) {
		if (!ref || typeof ref !== "string") {
			throw new ToolError("format is required: a format label like \"Better BibTeX\" or its translator ID (see list_export_formats)");
		}
		const list = await formats();
		const wanted = ref.trim().toLowerCase();
		const match = list.find(f => f.id.toLowerCase() === wanted) || list.find(f => f.label.toLowerCase() === wanted);
		if (!match) {
			throw new ToolError(`Unknown export format '${ref}'. Available: ${list.map(f => f.label).join(", ")}`);
		}
		return match;
	}

	function effectiveOptions(format, given) {
		if (given !== undefined && (typeof given !== "object" || given === null || Array.isArray(given))) {
			throw new ToolError("options must be an object like {\"exportNotes\": true}");
		}
		const options = {};
		for (const o of format.options) {
			options[o.name] = o.default;
		}
		const errors = [];
		for (const [name, value] of Object.entries(given || {})) {
			const spec = format.options.find(o => o.name === name);
			if (!spec) {
				errors.push(`'${name}' is not an option of ${format.label} (options: ${format.options.map(o => o.name).join(", ") || "none"})`);
				continue;
			}
			if (typeof value !== spec.type) {
				errors.push(`'${name}' expects a ${spec.type}`);
				continue;
			}
			options[name] = value;
		}
		if (errors.length) {
			throw new ToolError(errors.join("; "));
		}
		// As in the export window: annotations only travel with exported files
		if ("includeAnnotations" in options) {
			options.includeAnnotations = !!(options.exportFileData && options.includeAnnotations);
		}
		return options;
	}

	function scopeOf(args) {
		const given = ["collection", "items"].filter(k => args[k] !== undefined && args[k] !== null);
		if (given.length > 1) {
			throw new ToolError("Give either collection or items, not both (neither exports the whole library)");
		}
		if (args.collection) {
			const collection = Lib.resolveCollection(args.collection);
			return { kind: "collection", collection, name: collection.name, label: `collection ${Lib.collectionPath(collection)}` };
		}
		if (args.items) {
			const items = Lib.getItems(args.items);
			return { kind: "items", items, name: Zotero.getString("fileInterface.exportedItems"), label: `${items.length} items` };
		}
		return { kind: "library", name: Lib.libraryName(), label: Lib.libraryName() };
	}

	function runTranslation({ scope, format, options, location }) {
		return new Promise((resolve, reject) => {
			const translation = new Zotero.Translate.Export();
			if (scope.kind === "collection") {
				translation.setCollection(scope.collection);
			}
			else if (scope.kind === "items") {
				translation.setItems(scope.items);
			}
			else {
				translation.setLibraryID(Lib.libraryID());
			}
			translation.setLocation(Zotero.File.pathToFile(location));
			translation.setTranslator(format.id);
			translation.setDisplayOptions(Object.assign({}, options));
			translation.setHandler("done", (obj, worked) => {
				if (worked) {
					resolve();
				}
				else {
					reject(new ToolError(`Zotero could not export with ${format.label}; see Zotero's error console`));
				}
			});
			try {
				const maybePromise = translation.translate();
				if (maybePromise && maybePromise.catch) {
					maybePromise.catch(reject);
				}
			}
			catch (e) {
				reject(e);
			}
		});
	}

	function countEntries(text, extension) {
		if (extension === "bib") {
			return (text.match(/^@(?!comment|string|preamble)\w+\s*\{/gim) || []).length;
		}
		if (extension === "ris") {
			return (text.match(/^TY {2}- /gm) || []).length;
		}
		return undefined;
	}

	async function exportTool(args) {
		Lib.assertUserLibrary(args);
		const format = await resolveFormat(args.format);
		const options = effectiveOptions(format, args.options);
		const scope = scopeOf(args);
		const target = args.target_folder;
		if (!Util.isAbsolutePath(target || "")) {
			throw new ToolError("target_folder must be an absolute path (created if missing)");
		}
		let name = String(args.file_name || scope.name).trim();
		if (format.extension && name.toLowerCase().endsWith("." + format.extension.toLowerCase())) {
			name = name.slice(0, -(format.extension.length + 1));
		}
		name = Zotero.File.getValidFileName(name) || "export";
		const fileName = name + (format.extension ? "." + format.extension : "");

		// With "Export Files" Zotero writes a folder <name>/ holding <name>.<ext> and files/
		const location = PathUtils.join(target, options.exportFileData ? name : fileName);
		const output = options.exportFileData ? PathUtils.join(location, fileName) : location;
		if (await IOUtils.exists(location) && !args.overwrite) {
			throw new ToolError(`${location} already exists; pass overwrite: true to replace it (as Zotero's "Replace?" prompt would)`);
		}
		await IOUtils.makeDirectory(target, { createAncestors: true, ignoreExisting: true });

		const started = Date.now();
		await runTranslation({ scope, format, options, location });

		if (!(await IOUtils.exists(output))) {
			throw new ToolError(`The export finished but ${output} was not written`);
		}
		const stat = await IOUtils.stat(output);
		const result = {
			format: format.label,
			translator_id: format.id,
			scope: scope.label,
			path: output,
			folder: options.exportFileData ? location : undefined,
			bytes: stat.size,
			options,
			duration_ms: Date.now() - started
		};
		if (stat.size < 50 * 1024 * 1024) {
			const entries = countEntries(await IOUtils.readUTF8(output), format.extension);
			if (entries !== undefined) {
				result.entries = entries;
			}
		}
		if (options.keepUpdated) {
			result.note = "Better BibTeX now keeps this file updated whenever the exported items change (manage it in Better BibTeX's Automatic Export settings).";
		}
		await ZoteroMCP.Audit.record("export_library", { path: output, format: format.label, scope: scope.label, options });
		return result;
	}

	async function listTool(args) {
		Lib.assertUserLibrary(args);
		const list = await formats({ fresh: true });
		return {
			formats: list,
			note: "Pass the label (or id) as format and any options to change to export_library; unspecified options keep their defaults."
		};
	}

	return { formats, summary, resolveFormat, effectiveOptions, exportTool, listTool };
})();
