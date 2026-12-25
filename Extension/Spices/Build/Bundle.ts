/// <reference lib="deno.ns" />
import { compileWithStyles, injectStyles } from "./Styles.mjs"
import { licenseBanner, licenseURL } from "./License.mjs"
// System Imports
import { dirname, join, resolve, relative } from "jsr:@std/path@0.223.0"
import { ensureDir } from "jsr:@std/fs@0.223.0"

// ESBuild Imports
import * as esbuild from "npm:esbuild@0.20.2"
import { denoPlugins } from "jsr:@luca/esbuild-deno-loader@0.11.1"

// Build Imports
import { BuildName, BuildVersion } from "../Build/BuildDetails.ts"
import { compileAsync as SASSCompile } from "npm:sass@1.75.0"
import PostCSS from "npm:postcss@8.4.38"
import AutoPrefixer from "npm:autoprefixer@10.4.19"
import CSSNano from "npm:cssnano@6.1.2"
import CSSAdvancedNanoPreset from "npm:cssnano-preset-advanced@6.1.2"

export const RebornLicenseBanner = licenseBanner(await Deno.readTextFile(licenseURL))

// Helper functions
const WriteTextFile = (path: string, contents: string): Promise<void> => {
	return (
		Deno.mkdir(dirname(path), { recursive: true })
		.then(_ => Deno.writeTextFile(path, contents))
	)
}
const FormatCSSFile = (relativePath: string, css: string) => `/* ${relativePath} */\n${css}`

// Store our namespaces
const SCSSInlineStyleNamespace = "SCSS-Inline-Styles"
const CSSInlineStyleNamespace = "CSS-Inline-Styles"

// Bundle logic
type BundleConfiguration = {
	/*
		Release/Test are the same structure wise, one MJS file, one CSS file, and one MAP file. However,
		Test will NOT apply any optimizations like Release does.

		Offline bundles everything into a SINGLE file (with optimizations), it does NOT support auto-updating;
		this is meant for using the bundle locally in Spicetify without the need for a running Test file-server.
	*/
	Type?: ("Release" | "Test" | "Offline");

	VersionIdentifier?: string;
	FullscreenRelease?: { api: number; file: string; sha256: string };
}
export default async (bundleConfiguration: BundleConfiguration = {}): Promise<unknown> => {
  // Compile Folia's TSX, image globs and isolated Tailwind before esbuild embeds it.
  if (!bundleConfiguration.FullscreenRelease) {
  const foliaBuild = new Deno.Command("node", {
    args: [resolve(Deno.cwd(), "Folia/build.mjs")], env: { FOLIA_INLINE_ASSETS: "1" }, stdout: "inherit", stderr: "inherit",
  }).spawn()
  if (!(await foliaBuild.status).success) throw new Error("Folia build failed. Run npm ci in Extension/Folia first.")
  }
	// Determine any absolute configuration values
	const bundleType = (
		(bundleConfiguration.Type === undefined) ? "Release"
		: bundleConfiguration.Type
	)
	const applyOptimizations = (bundleType !== "Test")
	const versionIdentifier = (
		(bundleConfiguration.VersionIdentifier === undefined) ? BuildVersion
		: bundleConfiguration.VersionIdentifier
	)

	// Define where our build-directory is
	const buildDirectory = (
		(bundleType === "Offline") ? undefined // Offline builds get saved outside of this module
		: join("./Builds", ((bundleType === "Release") ? "Release" : "Test"))
	)

	if (buildDirectory !== undefined) await ensureDir(buildDirectory)

	// Store all our promises for the build process
	const styles = new Map<string, Promise<string>>()

	// Setup all our plugins
	const plugins: esbuild.Plugin[] = []
	if (bundleConfiguration.FullscreenRelease) plugins.push({
		name: "fullscreen-on-demand",
		setup(build) {
			build.onResolve({ filter: /FullscreenRuntime\.ts$/ }, () => ({ path: resolve("Source/Modules/FullscreenRuntimeOnline.ts") }))
		},
	})
	else plugins.push({
		name: "fullscreen-inline-assets",
		setup(build) {
			build.onResolve({ filter: /Folia\/dist\/folia\.mjs$/ }, () => ({ path: resolve("Folia/dist-inline/folia.mjs") }))
		},
	})

	{
		const resolverIndex = plugins.length
		plugins.push(...denoPlugins({ configPath: resolve(Deno.cwd(), "./deno.json") }))

		const postCSSProcessor = PostCSS(
			[
				applyOptimizations ? CSSNano({preset: CSSAdvancedNanoPreset(), plugins: [AutoPrefixer]})
				: AutoPrefixer
			]
		)
		const absoluteSourcePath = resolve("./Source")
		plugins.splice(
			resolverIndex, 0,
			{
				name: SCSSInlineStyleNamespace,
				setup(build) {
					// Now handle our build steps
					build.onResolve(
						{ filter: /.\.(scss)$/ },
						args => {
							return {
								path: resolve(args.importer, "..", args.path),
								namespace: SCSSInlineStyleNamespace
							}
						}
					)

					build.onLoad(
						{
							filter: /.*/,
							namespace: SCSSInlineStyleNamespace
						},
						args => {
							const css = SASSCompile(args.path)
								.then(result => postCSSProcessor.process(result.css, { from: args.path }))
								.then(result => FormatCSSFile(relative(absoluteSourcePath, args.path), result.css))
							styles.set(`${SCSSInlineStyleNamespace}:${args.path}`, css)
							return css.then(() => ({ contents: "" }))
						}
					)
				}
			},
			{
				name: CSSInlineStyleNamespace,
				setup(build) {
					// Now handle our build steps
					build.onResolve(
						{ filter: /.\.(css)$/ },
						args => {
							return {
								path: resolve(args.importer, "..", args.path),
								namespace: CSSInlineStyleNamespace
							}
						}
					)

					build.onLoad(
						{
							filter: /.*/,
							namespace: CSSInlineStyleNamespace
						},
						args => {
							const css = Deno.readTextFile(args.path)
								.then(contents => postCSSProcessor.process(contents, { from: args.path }))
								.then(result => FormatCSSFile(relative(absoluteSourcePath, args.path), result.css))
							styles.set(`${CSSInlineStyleNamespace}:${args.path}`, css)
							return css.then(() => ({ contents: "" }))
						}
					)
				}
			}
		)
	}

	// Build plugins finish their CSS work before output is assembled.
	const { result, css } = await compileWithStyles(() => esbuild.build({
		entryPoints: ["./Source/main.ts"],
		outfile: buildDirectory === undefined ? undefined : join(buildDirectory, `bundle@${versionIdentifier}.mjs`),
		plugins,
		platform: "browser",
		format: "esm",
		bundle: true,
		metafile: true,
		sourcemap: buildDirectory === undefined ? false : "linked",
		minify: applyOptimizations,
		banner: { js: RebornLicenseBanner },
		legalComments: "inline",
		define: { __FULLSCREEN_RELEASE__: JSON.stringify(bundleConfiguration.FullscreenRelease ?? null), __BUILD_VERSION__: JSON.stringify(BuildVersion) },
		write: false
	}), styles)
	if (buildDirectory === undefined) {
		return `${injectStyles(BuildName, css)}\n${result.outputFiles![0].text}`
	}
	for (const output of result.outputFiles ?? []) {
		await WriteTextFile(output.path, output.text)
	}
	await WriteTextFile(join(buildDirectory, `bundle@${versionIdentifier}.css`), css)
}
