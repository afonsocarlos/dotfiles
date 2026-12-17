vim.keymap.set("n", "cu", ":<C-U>Git reset --soft HEAD^<CR>", { buffer = 0, silent = true })
vim.keymap.set({ "n", "x" }, "<C-x>", "X", { buffer = 0, remap = true, silent = true })
