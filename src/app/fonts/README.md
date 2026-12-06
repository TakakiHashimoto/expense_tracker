# Self-hosted fonts

Loaded by `src/app/layout.tsx` through `next/font/local`, so the production
build needs no network access. Every file is byte-for-byte the upstream file
from the official Google Fonts repository at one pinned commit:

https://github.com/google/fonts/tree/4662aa00aa3cbe69de11428b65ead922c2ab9683/ofl

All three families are licensed under the SIL Open Font License 1.1. Each
family's `OFL.txt` is the licence file from the same upstream directory. No
Reserved Font Name is declared. The fonts are not modified, subset or converted.

| File | Upstream path | Version | SHA-256 |
|---|---|---|---|
| geist/Geist-Variable.ttf | ofl/geist/Geist[wght].ttf | 1.800, wght 100-900 | 73894e0448cae90a92b6c2f8732b7bb9acb7b94c418bff559dad4a18e1de9659 |
| geist/OFL.txt | ofl/geist/OFL.txt | | 1781d2806a07d91c4edf4740b88449fab7d0eadad53f7c351b94cd4d4eb8c00f |
| geist-mono/GeistMono-Variable.ttf | ofl/geistmono/GeistMono[wght].ttf | 1.701, wght 100-900 | d00e590b8eb3a59acc329b2d044fd143ae935090b7da33199ebee27cc7de8196 |
| geist-mono/OFL.txt | ofl/geistmono/OFL.txt | | 1781d2806a07d91c4edf4740b88449fab7d0eadad53f7c351b94cd4d4eb8c00f |
| poppins/Poppins-Regular.ttf | ofl/poppins/Poppins-Regular.ttf | 4.004 | 7e65201e9b79159e2300267cc885e16c8dcef2424cdfa09a29bfb0980a94a7ba |
| poppins/Poppins-Medium.ttf | ofl/poppins/Poppins-Medium.ttf | 4.004 | 90373e7d838d32468438fc3e152dca0bdb12edcab99ea639f158790b1ba1fd05 |
| poppins/Poppins-SemiBold.ttf | ofl/poppins/Poppins-SemiBold.ttf | 4.004 | d3bf1bdaf0550e83da9ac0b1d1d9fe6db086835a83aa28578e609a394b9a0286 |
| poppins/Poppins-Bold.ttf | ofl/poppins/Poppins-Bold.ttf | 4.004 | 983676516167748b74de6f4771fb384c664fd913acb8b471122ecacf5da5ea6c |
| poppins/OFL.txt | ofl/poppins/OFL.txt | | 6be04893d770899a015649c7aa3b582f871b272f8747a92b78b17c3e5c8b2573 |

The versions are the same as those served by the Google Fonts API, which
`next/font/google` used before. These files cover every codepoint of every
subset that the API serves for these families.

To check a file:

```
sha256sum src/app/fonts/*/*
```
