# OASIS DITA 1.3 DTD modules

The files in this folder are the standard DITA 1.3 document type definitions published by
OASIS (Copyright (c) OASIS Open, all rights reserved), copied unchanged from the
`org.oasis-open.dita.v1_3` plugin that ships with the DITA Open Toolkit.

DITA Glass bundles them so the DTD check works with only your own DTD shells
(`topic.dtd`, `bookmap.dtd` and their `.mod`/`.ent` files): the standard modules those
shells refer to (`-//OASIS//ENTITIES DITA 1.3 ...//EN`, `-//OASIS//ELEMENTS DITA ...//EN`)
are found here through `catalog.xml`, without a DITA-OT install.

Source: https://docs.oasis-open.org/dita/dita/v1.3/ and https://github.com/oasis-tcs/dita
