# @cornerstonejs/tools

Cornerstone is a set of JavaScript libraries that can be used to build web-based medical imaging applications. It provides a framework to build radiology applications such as the [OHIF Viewer](https://ohif.org/).

This library, _@cornerstonejs/tools_, provides manipulation, annotation, and segmentation tools as well as a tool framework for building interactive imaging applications.

You can find the Cornerstone documentation [on the website](https://cornerstonejs.org/).

## Localization utilities

The tools utilities expose a synchronous localization registry:

```ts
import { utilities } from '@cornerstonejs/tools';

utilities.setLocale('de');
utilities.translate('measurement.isotropic', 'isotropic'); // isotrop
utilities.registerLocale('de', { measurement: { isotropic: 'Isotrop' } });
utilities.registerLocale('de', { measurement: { max: 'Maximum' } });
utilities.translate('measurement.max', 'Max'); // Maximum
```

English, German, Spanish, French, Italian, Dutch and Portuguese legacy tool
strings are built in. The active locale defaults to `en`. Registering a locale merges its translations
with existing entries, including nested objects, replacing keys supplied again.
Nested translations use dot-separated lookup keys. Locale identifiers are
canonicalized BCP 47 language tags. Missing keys fall back to parent locales,
registered English translations, and finally the supplied English default.
Spanish, French, Italian, Dutch and Portuguese currently contain only their
legacy translations; other strings fall back to English.
Unregistered locales are permitted and use the same fallback.

Measurement readouts use space grouping and a comma decimal separator in every
locale, with up to three fractional digits. Changing the active locale affects
subsequent renders; it does not automatically trigger viewport renders. Custom
tool text callbacks remain responsible for their own localization.
