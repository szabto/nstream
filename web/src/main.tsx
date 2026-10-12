import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import { App } from './App.tsx'
import { isTizen } from './apiBase.ts'
import { FilterProvider } from './filter.tsx'
import { registerTvKeys } from './nav/tvKeys.ts'
import './styles.css'

if (isTizen()) document.body.classList.add('tv')
registerTvKeys()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <FilterProvider>
        <App />
      </FilterProvider>
    </BrowserRouter>
  </StrictMode>,
)
