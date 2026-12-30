# @cornerstonejs/tools

Cornerstone is a set of JavaScript libraries that can be used to build web-based medical imaging applications. It provides a framework to build radiology applications such as the [OHIF Viewer](https://ohif.org/).

This library, _@cornerstonejs/tools_, provides manipulation, annotation, and segmentation tools as well as a tool framework for building interactive imaging applications.

You can find the Cornerstone documentation [on the website](https://cornerstonejs.org/).

## Localization utilities

The tools utilities expose a synchronous localization registry:

```ts
import { utilities } from '@cornerstonejs/tools';

utilities.setLocale('de');
utilities.translate('isotropic', 'isotropic'); // isotrop
utilities.registerLocale('de', { isotropic: 'Isotrop' }); // override
```

English, German, Spanish, French, Italian, Dutch and Portuguese legacy tool
strings are built in. The active locale defaults to `en`. Registering a locale merges its translations
with existing entries, replacing keys supplied again. Locale identifiers are
canonicalized BCP 47 language tags. Missing keys fall back to parent locales,
registered English translations, and finally the supplied English default.
Unregistered locales are permitted and use the same fallback.

These utilities do not yet localize tool displays, format measurements or
trigger viewport renders.
