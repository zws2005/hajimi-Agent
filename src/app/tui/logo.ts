// Truecolor pixel data for the TUI mascot: 24x18 half-block cells.
// Rendered with the upper-half block glyph, so each pair of pixel rows is one text row.
export const LOGO_WIDTH = 24;

const PIXELS: readonly (readonly string[])[] = [
  ["f0e9e1", "efece0", "efede1", "f1ede3", "f3efe4", "f2ebe2", "fdf8f0", "f8f6eb", "ddd9cf", "d9d3c5", "b6b0a0", "c5baa4", "bfb7a3", "cfc5b1", "f0e8d6", "eceadd", "fcfbef", "fbf7ec", "f2ece1", "f5f2e6", "f4f1e5", "f3eee3", "f3eee4", "f4eee3"],
  ["f1ece2", "f1efe2", "f3efe4", "f5efe5", "f4f0e4", "fffff5", "cccbc0", "9e9887", "b5a78c", "c7af8b", "d3b98d", "e4c38f", "e0c698", "e1ca9f", "f1d8ad", "d6c3a4", "a19a8b", "dddacf", "fffff6", "f6f3e8", "f5f1e5", "f5f1e5", "f5f0e5", "f6f0e6"],
  ["f2eee3", "f1eee2", "f3f0e5", "f6f1e6", "fcfaed", "9c9687", "a49577", "c9b18a", "c9aa80", "cdaf86", "dabc90", "c8a77a", "c9a87c", "cdaa7b", "cba87b", "debb8b", "c4a170", "a89375", "b29c85", "f4edde", "f8f5e7", "f5f1e4", "f6f2e6", "f7f4e7"],
  ["f1ede0", "f5f1e5", "f4efe4", "fefef5", "a6a398", "504231", "d6c6a7", "c3a982", "aa895f", "95764f", "6a4723", "75532e", "8b6940", "8d673f", "a0794c", "986e3f", "b18959", "e2c297", "563c25", "cdc1b2", "fefdf2", "f9f3e5", "faf5e8", "f8f4e6"],
  ["dee4d8", "e7e5da", "f8f6ea", "f5f2e6", "626157", "b4a58a", "bba580", "ad9169", "7d5c37", "907350", "8d7353", "ad9372", "c2a885", "c9ae89", "d2b28c", "ceaa7e", "886741", "ac8a5f", "9a876a", "817e75", "fffffb", "f3edde", "efeae0", "ebebee"],
  ["e2f4e6", "dedfd2", "f1efe8", "bfc0b6", "2b2d24", "625841", "8e7148", "775f3f", "412f1d", "99866c", "d4bd9a", "e1c6a0", "ebd1ab", "eed3ad", "c5aa87", "68533c", "a18767", "a08058", "68563c", "6a6150", "efece2", "e5dfd3", "e2dfd4", "e3eef0"],
  ["e7faee", "e3ebde", "f5f6ea", "707570", "22251c", "2b291c", "6e5c41", "4d4232", "000000", "736855", "e4c9a3", "e3c297", "e6c499", "f9d9ae", "b7a081", "070200", "5a4734", "a18460", "352f20", "3b372a", "b6b3aa", "f3f1e2", "e4e6d9", "e5f0ef"],
  ["e2ebee", "e6ebe3", "eaf2e6", "555b52", "1c1d13", "26261b", "8c795e", "947c61", "9c896f", "c6b495", "c39e7c", "e1a789", "e4a384", "d09c76", "eccea5", "d5ba96", "c7a57f", "c4a37c", "353022", "18180f", "a8a79c", "f4f4e3", "e7eee5", "eff4ef"],
  ["f1ede8", "f7f3ef", "a3a099", "111105", "1f2118", "2f2c1b", "baa482", "d0b697", "cdb99c", "c0af95", "cbaa8d", "bd856c", "c18970", "deb698", "ddc3a2", "e6cca9", "efcfa7", "f1cea2", "514530", "161409", "e0dace", "f8eee3", "f4efe8", "fdfbef"],
  ["fdf9ec", "f9f7f0", "e4e2dc", "717066", "0e0e08", "5e5744", "cdbb9a", "cabba1", "cebea5", "b7a083", "bca486", "aa896b", "a48369", "bfa487", "bea383", "dbc3a4", "dfc5a5", "e8cba6", "8b7e68", "a09b8c", "f8f3ea", "f5f1e7", "fcf9ed", "fdf9ed"],
  ["fffcf0", "f1efe5", "eeede4", "f9f8eb", "aaaa9e", "79776a", "98907c", "8e8370", "887f6d", "655640", "79644d", "a1866c", "aa8b71", "a5886d", "a4896d", "c7b29a", "c9b097", "e0ccae", "fdfae6", "fefae6", "f6f1df", "ece9e2", "fbf8ed", "fefaed"],
  ["fefbef", "fcfbef", "eeefe4", "edecdf", "ffffff", "b4b7b0", "9d8246", "836426", "57441f", "2a2513", "67553d", "af9476", "b29679", "b09172", "af8d67", "c2955b", "d4973d", "e4b766", "edeee8", "f9f3eb", "f5f5e4", "f9fbee", "fefcee", "fefcee"],
  ["fdfbef", "fefcf0", "fefcf2", "f8f9f1", "eae9e2", "6d716b", "af9048", "dca337", "936819", "b57b18", "ab7015", "aa6e17", "ad6f19", "bb7a1b", "c07a0e", "8a5605", "e6a32d", "98732b", "817c6c", "f8f5ed", "fcfdf4", "fffff0", "fefcef", "fefcef"],
  ["fdfbef", "fbf9ee", "fffffc", "d6d5c6", "74663e", "1b1a0e", "383726", "736743", "403926", "a57721", "c78510", "cb8711", "d18b11", "d68f17", "b4812b", "53472f", "7c6a43", "28261b", "2e250d", "8f784b", "eceadd", "fefef3", "fcf8ec", "fdfaee"],
  ["fefbef", "fefbef", "fffff9", "928f75", "453f19", "2a2308", "091112", "63614d", "9b8759", "766541", "895a0e", "b37b19", "bb8119", "86590d", "766745", "a38b5b", "554f3c", "201e13", "523e13", "726644", "e9e5d5", "fefef4", "fcf8eb", "fdfaed"],
  ["f4f2e6", "f2f1e6", "f8f7ed", "918d75", "434023", "8e7132", "aa883b", "574926", "5c4f2d", "211e10", "060a06", "10130c", "11120a", "030704", "1e1c0d", "564826", "634d1f", "cd9835", "f1c779", "fbfcf3", "fffff2", "fdfcec", "fdfbec", "fdfcec"],
  ["e4e4da", "ddded6", "d7d9d5", "d4d7d5", "c2c4bf", "c5b99e", "cba24f", "b28738", "865f21", "805812", "845d15", "7f5913", "805811", "895e14", "885b15", "926420", "c38e39", "dba958", "ecd6b6", "fbeed7", "fcf0d9", "fef4e0", "fef6e4", "fdf7e5"],
  ["f3f0e4", "eeebdf", "e7e5da", "e1dfd5", "dbd7ca", "d2cbbc", "cbbea8", "bbad97", "a59079", "987e60", "a98b61", "b29061", "b28f5f", "ae8d61", "9f8363", "b3987f", "d3ba9c", "e8d1b2", "f3dfc4", "f7e7cc", "fbecd4", "fceed9", "fcf0db", "fcf2dd"],
];

function rgb(hex: string): string {
  return `${parseInt(hex.slice(0, 2), 16)};${parseInt(hex.slice(2, 4), 16)};${parseInt(hex.slice(4, 6), 16)}`;
}

export const LOGO_ROWS: readonly string[] = Array.from(
  { length: PIXELS.length / 2 },
  (_, row) => {
    const top = PIXELS[row * 2];
    const bottom = PIXELS[row * 2 + 1];
    let line = "";
    for (let column = 0; column < LOGO_WIDTH; column += 1) {
      line += `\x1b[38;2;${rgb(top[column])}m\x1b[48;2;${rgb(bottom[column])}m\u2580`;
    }
    return `${line}\x1b[0m`;
  }
);
