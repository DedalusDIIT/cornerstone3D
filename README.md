# [Cornerstone.js](https://cornerstonejs.org/) &middot; ![GitHub license](https://img.shields.io/badge/license-MIT-blue.svg)

Cornerstone is a set of JavaScript libraries that can be used to build web-based medical imaging applications. It provides a framework to build radiology applications such as the [OHIF Viewer](https://ohif.org/)

- **Fast:** Cornerstone leverages WebGL to provide high-performance image rendering and WebAssembly for fast image decompression.
- **Flexible:** Cornerstone provides APIs for defining custom image, volume, and metadata loading schemes, allowing developers to easily connect with proprietary image archives.
- **Community Driven:** Cornerstone is supported by the [Open Health Imaging Foundation](https://ohif.org/). We publish our roadmap and welcome contributions and collaboration.
- **Standards Compliant:** Cornerstone's core focus is Radiology, so it provides DICOMweb compatibility out-of-the-box

[Learn how to use Cornerstone3D in your project](https://www.cornerstonejs.org/docs/getting-started/overview).

## Local Setup

This repository is pinned to pnpm 12.8.1 via `packageManager`. Use Corepack to
run the pinned version:

```bash
corepack enable
pnpm install --frozen-lockfile
```

The repo disables pnpm's own package-manager auto-switching because some
standalone pnpm installs try to download a platform-specific pnpm binary and
can fail before any install command runs. Corepack and CI still use the pinned
pnpm version.

## Documentation

You can find the Cornerstone documentation [on the website](https://cornerstonejs.org/).

The documentation is divided into several sections

- [Tutorial](https://cornerstonejs.org/docs/category/tutorials)
- [Main Concepts](https://cornerstonejs.org/docs/category/concepts)
- [Live Examples](https://www.cornerstonejs.org/docs/examples)
- [API Reference](https://cornerstonejs.org/api)
- [How-to Guides](https://cornerstonejs.org/docs/category/how-to-guides)
- [FAQ](https://cornerstonejs.org/docs/faq)
- [How-to Contribute](https://cornerstonejs.org/docs/category/contributing)

## OHIF Downstream Validation

The Cornerstone3D build includes an OHIF checkout and test linked to the current
branch of CS3D in order to test compatibility with the checked out version.
This ensures that CS3D changes do not break the OHIF Viewer before they are
published.

Additionally, the OHIF pipeline can build and deploy a **preview release**
against a CS3D branch for manual testing. This pipeline does not re-test the
CS3D side but is intended for manual validation of changes in the full viewer.

Some tests in OHIF may need additional wait time built in to enable them to pass on slower servers

### How it works

The downstream validation is defined in
[`.github/workflows/ohif-downstream.yml`](.github/workflows/ohif-downstream.yml).
It runs on every CS3D pull request and `workflow_dispatch`:

1. Checks out the CS3D PR branch and builds it (`pnpm run build:esm`).
2. Checks out the OHIF Viewer at a ref resolved for that run: by default
   `master`; on pull requests you can override with a line in the PR description
   (see below); on `workflow_dispatch` you can set the `ohif_ref` input.
3. Installs OHIF dependencies, then symlinks the locally built CS3D packages
   into OHIF's `node_modules` via
   `scripts/link-ohif-cornerstone-node-modules.mjs`.
4. Runs OHIF unit tests and Playwright e2e tests against the linked build.

### Choosing the OHIF Viewer ref (`OHIF_REF` / `ohif_ref`)

By default the workflow checks out `master` of [OHIF/Viewers](https://github.com/OHIF/Viewers).
You can point downstream validation at another branch or tag **without editing
the workflow file**:

**On a CS3D pull request** — add a line to the PR description (same style as
OHIF uses for `CS3D_REF:` on the OHIF side):

```text
OHIF_REF: your-branch-or-tag
```

The first line matching that pattern wins; the value is the first token after
the colon (no spaces in the ref). If you omit this line, the job uses `master`.

**When running the workflow manually** — use the **ohif_ref** input on
`workflow_dispatch` (defaults to `master`).

**Coordinated CS3D + OHIF changes** — when a feature needs changes in both
repositories, create an OHIF branch whose **name matches your CS3D branch**
(e.g. both `feat/shared-thing`). Then put `OHIF_REF: feat/shared-thing` in the
CS3D PR body (or set **ohif_ref** to that name for a manual run). Matching
names make it obvious which Viewer branch pairs with which Cornerstone branch
and avoid juggling unrelated branch names across the two repos.

> **Tip:** This pairs with the OHIF side of the integration. The OHIF repo uses
> the `ohif-integration` label and `CS3D_REF:` in the PR body to test an OHIF
> PR against a CS3D branch. Together, `OHIF_REF:` here and `CS3D_REF:` there
> let both sides run the full test suite against unpublished code. See the
> [OHIF Viewer README — Cornerstone3D Integration Testing](https://github.com/OHIF/Viewers#cornerstone3d-integration-testing)
> for details on the OHIF side.

## Local Development: Linking & Unlinking

### Dedalus measurement packages

The Dedalus tools and DICOM loader require the matching Dedalus core. Install
all three under the `@cornerstonejs/*` names so they share the same core cache:

```json
{
  "@cornerstonejs/core": "npm:@dedalusdiit/cornerstone3d-core@5.29.5-ded2.0.1",
  "@cornerstonejs/tools": "npm:@dedalusdiit/cornerstone3d-tools@5.29.5-ded2.0.1",
  "@cornerstonejs/dicom-image-loader": "npm:@dedalusdiit/cornerstone3d-dicom-image-loader@5.29.5-ded2.0.1"
}
```

Verify the installed dependency tree contains only one copy of
`@cornerstonejs/core` for these packages. Version constraints alone cannot
guarantee the identity of an aliased package.
These changes are limited to core, tools and DICOM image loader. Metadata and SR
adapters remain unchanged dependencies; no additional fork packages are published.

Measurement statistics are isolated by viewport and measurement-source revision.
Cache admission, removal and first/last pin transitions refresh associated targets,
including associations registered before loading completes. Associations are indexed
by displayed and DICOM image ID; cache events also invalidate measured offscreen
frames without redrawing a different current frame.
Complete imported SR statistics with explicit `isQuantitative: true` provenance
remain usable until the viewport's source changes. The application's import
integration must supply that provenance; unmarked legacy stack statistics must
be recalculated.
Verified imports are stamped at the current revision, even if loading or
registration occurred before import.
The legacy `annotation.data.cachedStats` shape is preserved, but represents the last
calculated viewport. A viewport-specific export must select its data explicitly:

```ts
const targetId = `imageId:${viewport.getCurrentImageId()}`;
const data = tools.utilities.getViewportMeasurementStatsData(
  annotation,
  viewport,
  [targetId]
);
if (!data.cachedStats[targetId]) {
  throw new Error(
    'Calculate current viewport measurement statistics before export'
  );
}
const exportAnnotation = { ...annotation, data };
```

Pass that snapshot, not the shared annotation, to the exporter. Source registration,
release and cache changes invalidate stale entries; the selector omits missing,
stale or incomplete statistics rather than returning another viewport's values.
An invalidated annotation is rejected before rendering or recalculation, so
pre-edit numbers cannot be exported with updated handles.
Probe exports require finite values, and circle/rectangle exports require finite
area, mean, standard deviation and maximum statistics.
Display-only intensity statistics are marked `isQuantitative: false` and omitted
from quantitative exports. Screen rendering uses
`getViewportMeasurementRenderStatsData` instead: it preserves available ROI geometry
and approximate display readouts without treating them as quantitative DICOM values.
Callers must use the selector before quantitative export. Changes to direct SR
adapter behavior, including calibrated ellipse perimeter export, are outside
this three-package scope.

Pixel Value, Probe and circle/rectangle ROI tools never infer quantitative HU from
a grayscale rendered image alone. They require a validated DICOM measurement source
or decoded, quantitatively scaled DICOM display pixels whose buffer is the one
actually sampled. MR frames with no linear transform use raw DICOM values; partial
or malformed transforms and modality LUTs remain unsupported, including incomplete
MR and ultrasound transforms whose missing components must not be filled in.
Declared CT Rescale
Type units take precedence over the HU default; an explicitly unspecified type has
no unit label.
Active Pixel Value tools detach on group destruction and automatically reattach
when an enabled viewport remains in their tool group. Group destruction uses
instance-specific cleanup, not unrelated tools' disable hooks.

Public color converters at the package root and `imageLoader` entry point keep
their promise-returning API. Internal conversion helpers are synchronous, and
decode/conversion errors reject the image load rather than leaving it pending.
Retained cache images keep their cleanup owner independently of progressive
load objects until replacement or removal, even when pinning happens after the
progressive reload begins. Shrinking replacements count the bytes
they release, including after the cache limit is reduced.

Part 10 measurement loading validates the entire rescale Decimal String rather
than accepting a numeric prefix. Decaching a pending measurement load permits an
immediate retry without letting stale work remove the retry's metadata. Only the
decoded frame and extracted metadata remain cached; measurement images do not
retain a full Part 10 dataset in `image.data`. Decoder input is detached from the
full instance buffer and pending byte copies are released after admission.
Part 10 loaders retrieve the base instance URL while retaining the URL-selected
frame index, and reject selectors outside the instance's frame count. This path
supports full Part 10 instances, not prefetched single-frame resource responses
cached under a shared instance key. Frame-like text in query values or fragments
is not a frame selector in the loader's URL parser.
Stack measurements wait until `getCornerstoneImage().imageId` matches the requested
frame, rather than sampling an image left over from an in-flight scroll. ECG keeps
its waveform calibration path, and ultrasound spectrum coordinate units remain
visible even when pixel intensities are display-only.

Two scripts are provided for linking a local CS3D build into an OHIF checkout
so you can iterate without publishing:

### Link

From the **CS3D repo root**, after building (`pnpm run build:esm`):

```bash
node scripts/link-ohif-cornerstone-node-modules.mjs /path/to/ohif
```

This replaces the installed `@cornerstonejs/*` packages inside OHIF's
`node_modules` with symlinks pointing to the local CS3D build output. The
following packages are linked:

| Package                                   | Local path                          |
| ----------------------------------------- | ----------------------------------- |
| `@cornerstonejs/adapters`                 | `packages/adapters`                 |
| `@cornerstonejs/ai`                       | `packages/ai`                       |
| `@cornerstonejs/core`                     | `packages/core`                     |
| `@cornerstonejs/dicom-image-loader`       | `packages/dicomImageLoader`         |
| `@cornerstonejs/labelmap-interpolation`   | `packages/labelmap-interpolation`   |
| `@cornerstonejs/metadata`                 | `packages/metadata`                 |
| `@cornerstonejs/nifti-volume-loader`      | `packages/nifti-volume-loader`      |
| `@cornerstonejs/polymorphic-segmentation` | `packages/polymorphic-segmentation` |
| `@cornerstonejs/tools`                    | `packages/tools`                    |

After linking, start OHIF's dev server (`pnpm run dev`) and any
changes you make in CS3D (after rebuilding) will be reflected immediately.

### Unlink

To restore the registry-installed packages:

```bash
node scripts/unlink-ohif-cornerstone-node-modules.mjs /path/to/ohif
```

This removes the symlinks and runs `pnpm install --frozen-lockfile` in the OHIF
directory to restore the original packages.

### Typical workflow

```bash
# 1. Build CS3D
cd /path/to/cornerstone3D
pnpm install --frozen-lockfile
pnpm run build:esm

# 2. Link into OHIF
node scripts/link-ohif-cornerstone-node-modules.mjs /path/to/ohif

# 3. Start OHIF
cd /path/to/ohif
pnpm run dev

# 4. Iterate — rebuild CS3D after changes:
cd /path/to/cornerstone3D
pnpm run build:esm
# OHIF dev server picks up changes automatically

# 5. When done, unlink
node scripts/unlink-ohif-cornerstone-node-modules.mjs /path/to/ohif
```

> **Tip:** For the `pnpm link` based approach (useful when working on a single
> package rather than the full set), see the
> [Linking Cornerstone Libraries](packages/docs/docs/contribute/linking.md) doc.

## Troubleshooting

If unit tests fail with **\"Cannot find module '../build/Release/canvas.node'\"**, the native `canvas` addon wasn’t built. Run `pnpm run rebuild:canvas`; if that doesn’t fix it, see [docs/troubleshooting.md](docs/troubleshooting.md#unit-tests-cannot-find-module-buildreleasecanvasnode).

## Support

Users can post questions and issues on the [Open Health Imaging Foundation (OHIF) Community Forum](https://community.ohif.org/). Developer issues or bugs can be reported as [Github Issues](https://github.com/cornerstonejs/cornerstone3D/issues).

The [OHIF Resources page](https://v3-docs.ohif.org/resources) may be of interest to Cornerstone users, as it includes presentations and demonstrations of OHIF and Cornerstone.

## Contributing

### [Code of Conduct](./CODE_OF_CONDUCT.md)

Cornerstone has adopted a [Code of Conduct](./CODE_OF_CONDUCT.md) that we expect project participants to adhere to.

### [Contributing Guide](https://cornerstonejs.org/docs/category/contributing)

Read our guide on [How-to Contribute](https://cornerstonejs.org/docs/category/contributing) and about our [Issue Triage process](https://v3-docs.ohif.org/development/our-process).

### Testing

The repository has three browser-level test paths:

- [`scripts/run-karma.sh`](./scripts/run-karma.sh) for legacy and compatibility rendering/tool tests.
- [`scripts/run-playwright.sh`](./scripts/run-playwright.sh) for end-to-end example coverage, including the Generic viewport suite.
- [`vitest.browser.config.ts`](./vitest.browser.config.ts) for low-level browser-mode rendering tests.

Start with:

```bash
./scripts/run-karma.sh
./scripts/run-playwright.sh
yarn test:vitest:browser
```

Detailed usage, wrapper flags, report output, and baseline management live in the contributor docs:

- [Writing Karma Tests](https://www.cornerstonejs.org/docs/contribute/karma-tests)
- [Writing Playwright Tests](https://www.cornerstonejs.org/docs/contribute/playwright-tests)

Vitest browser-mode tests currently live only in-repo. Use `yarn test:vitest:browser`, `yarn test:vitest:browser:update`, and `yarn test:vitest:browser:ui`. The test files are matched from `tests/vitest-browser/**/*.browser.test.ts`.

### License

Cornerstone is [MIT licensed](./LICENSE).
