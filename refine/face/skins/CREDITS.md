# Credit

The skin in this folder comes from three scans of the same collection, and the credit must stay with it wherever it is used:

> HSRD-100: 100 High-Quality 3D Human Scans Dataset, Digital Reality Lab, https://huggingface.co/datasets/digitalrealitylab/HSRD-100, CC BY 4.0

| Person in the collection | Used for | Where |
|---|---|---|
| HSR0112 (woman, 60), Body-018 | the woman with the shawl | this folder and `her-skin/` |
| HSR0027 (woman, 41), Body-025 | Hannah | `men-and-women/` |
| HSR0040 (man, 50), Body-023 | Oliver | `men-and-women/` |

**What we changed:** from the close photos and the 3D shape of each person we worked out maps of the bumps, colour, shine and roughness.
We took out their moles, loose hairs, wrinkles (HSR0027 and HSR0040) and stubble (HSR0040). We filled the holes (hair, eyes, lips, beard)
with other parts of the same person's own skin.

`her-skin/` holds the maps of HSR0112, `men-and-women/hannah-skin/` those of HSR0027 and `men-and-women/oliver-skin/` those of HSR0040. `code/savemaps.py` opens them. The real photos of the three people are not in this folder.
