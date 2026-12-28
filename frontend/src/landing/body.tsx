import type { ReactNode } from "react";
import { Connect } from "./connect";

/**
 * The landing page's sections, as they were designed: this file is the markup
 * that was hand-written once, kept in one place and rendered by React so the
 * few controls inside it can be components.
 */
export function LandingBody({
  receipt,
  copyButton,
  scrolled,
}: {
  receipt: ReactNode;
  copyButton: ReactNode;
  scrolled: boolean;
}) {
  return (
<div>
  <header className="topbar" id="topbar" data-scrolled={scrolled ? "true" : "false"}>
    <div className="wrap topbar-inner">
      <a className="brand" href="#top">
        <span className="mark" aria-hidden="true" />
        Bailey
      </a>
      <nav className="nav" aria-label="Sections">
        <a href="#where">Where it works</a>
        <a href="#data">The gate</a>
        <a href="#install">Install</a>
      </nav>
      <div className="nav-actions">
        <Connect>Connect</Connect>
      </div>
    </div>
  </header>
  <main id="top">
    <section className="hero">
      <div className="wrap">
        <h1>An agent that <br />buys stocks, and <br /><em className="checked">shows its work.</em></h1>
        <p className="lede">
          Ask for “$2 of Apple every Friday, if it’s 3% under its average” and Bailey picks the token, finds the pool and
          checks the price. Then it buys, or it tells you why it won’t. No buy can spend more than <strong>$5</strong>, and
          none can take more than <strong>1% of the pool</strong> it trades against.
        </p>
        <div className="actions">
          <Connect>Connect in two minutes</Connect>
        </div>
        <p className="chains">
          <span className="stack">
            <svg className="chain" width={18} height={18} viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="m23.8764 18.0313-3.962 4.1393a.9201.9201 0 0 1-.306.2106.9407.9407 0 0 1-.367.0742H.4599a.4689.4689 0 0 1-.2522-.0733.4513.4513 0 0 1-.1696-.1962.4375.4375 0 0 1-.0314-.2545.4438.4438 0 0 1 .117-.2298l3.9649-4.1393a.92.92 0 0 1 .3052-.2102.9407.9407 0 0 1 .3658-.0746H23.54a.4692.4692 0 0 1 .2523.0734.4531.4531 0 0 1 .1697.196.438.438 0 0 1 .0313.2547.4442.4442 0 0 1-.1169.2297zm-3.962-8.3355a.9202.9202 0 0 0-.306-.2106.941.941 0 0 0-.367-.0742H.4599a.4687.4687 0 0 0-.2522.0734.4513.4513 0 0 0-.1696.1961.4376.4376 0 0 0-.0314.2546.444.444 0 0 0 .117.2297l3.9649 4.1394a.9204.9204 0 0 0 .3052.2102c.1154.049.24.0744.3658.0746H23.54a.469.469 0 0 0 .2523-.0734.453.453 0 0 0 .1697-.1961.4382.4382 0 0 0 .0313-.2546.4444.4444 0 0 0-.1169-.2297zM.46 6.7225h18.7815a.9411.9411 0 0 0 .367-.0742.9202.9202 0 0 0 .306-.2106l3.962-4.1394a.4442.4442 0 0 0 .117-.2297.4378.4378 0 0 0-.0314-.2546.453.453 0 0 0-.1697-.196.469.469 0 0 0-.2523-.0734H4.7596a.941.941 0 0 0-.3658.0745.9203.9203 0 0 0-.3052.2102L.1246 5.9687a.4438.4438 0 0 0-.1169.2295.4375.4375 0 0 0 .0312.2544.4512.4512 0 0 0 .1692.196.4689.4689 0 0 0 .2518.0739z" fill="#9945ff" /></svg>
            <img className="chain" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAMgAAADICAYAAACtWK6eAAAeBElEQVR4nOydDXSU1ZnHf2+AIXxMJsBkJJlMEo1AyAAZCN9fCciXICFiIkfAAgZ6FnCl2tK6XWtC/Tqta11XwR7bYli27mqoIotSC2oiVkGKpGoC6MICIQpJkIRgCAEyey7jXdvBKDEz877vzP09h8P7PHcCOTnvP/fruc/tjCJ42LN6Agl0dcRjTXcA8XSN602MOxYQbT2AbkBXwAJEyS8FmoHzX/59FmjkTEU952tPA3U0HTlJ05Eq4FPqys7KL1IWWNPkg6IDRCdq9BkziN6jh9HNNRRnvhsYjMY18iNBxcsJoJLqkg85V7WPz3e9z6l3P6L5uFd+RAlECSQ0ArGmW+jZL4NYTyb2bA82z0gssQOA7vIjBqGJlvoDNJTvoa60nPryvZx6p5yW2gvyA0ogSiCBEYg9y0l8zmxcC3Po6shGo5v/R0yBl2bO15RS9R8v89mWLdSVfSqblECUQK5eIKKX6DViIgm5OcTnTkRjsN/8IBysFS/7+WzzDk5uf4OTr7xJ09FG2agEogRypUBS7x5BSsEd2NwLAKsMRwhN1JZu5PC631BdslcGlUAiXSBJizLpO2sujql5WGL7y3BE01L/MTXbX+TEK5s4tmGvEkikCUSsOqUULGBg0Y/QyJBhxdfg5a/sL3qEI7/bRPPxSzKsBBKOArFnJZK8eCVJi29HwynDiqvAy6ccK97A0eKnqSur8mtVAjGtQCxxGq75N5GyrIAY9yw01OZoRzZHvVykseI1Pn70SU68up2W2lbZpARiNoEkLfLQb/UqbO55X+5YKwucnaWhYhOfPLqOYxv2yKASiBkEklaYQ+qKu+nqyAr7XwL6Wyvna97iwMO/5NAT22RQCcSIAknIG8yQX62lu2uCDClCyLmq9/jgniVUb6qUIbPTST6YGmt6b4Y9U8jA+9fTxXadDCtCTBebk8Rbl2HzWGk+cYimo/WySfUgevUgGU/NI3Xlr4FYvxaFvnzBobUF/PXO52VA9SCh7EHi53iY+FYxjkk/URPwgE/AA2EWeo/Mw5k/hnPVH3L24EnZoHqQYPYglrgoPGtX48z/ORoW/2aFITnP8ZIHKF/5iNmWhc3VgzjzhzLqheexjytAM3HvF3nWmRj3ZJz502n+9H0aK0/4tasepMM9yMjnf0DirY+FYVZtpNlFjr/wI96b94QMqB6kIz2IPSuZsa9sJG7SXaYcEirztyhi3DNw5g/nTMU7NB1tkA1KIO0VSFrhHDKLtxHtUAmF35RQaEa6OvqTtHgRF+oPcHr3QRlWArkagYj8qcziIlJXrkMz3FFWZYEycTKz74x8rG6N2tKdXGryqjnIt81BrOk2Rvx+PbGeuTKkiADqy19kz4I7aKxsUAJpSyD2rFQmlL6ORrIMKSIIL0fYmX0DdWWHZUgNseQQK60wiyH/upnO0UockSgOYRqxxOfeTFT0PurKjsqwEkha4S2kF22lU7RKFzFWukjo6RRtIy574eWCEnVllZEtkC42jf73/gPpRc8IT4YVEU8Ucdk5eDlFQ/leWs/7NUfKHGT8m/fhyH5AugrFFdSU3s/bkx6IvB5k2LNLcOY+briFAmXGsh4pWXRLqaKu9ANaz3sjowcZ8cISXPm/jfC0kctpI52ioHtXiP6bAWarF75ohmZVJFQWCb1ETekveHvSP8tA+ApE9Bwpi3+j+/wnyBalgbM3DHBCal9IssO1DojvBXExENvD96dHtPyKK7l4CRrPwekv4FQj1DRA9edwrBaO1ML+43CgGpr0G6KHklaOFC/l/SXPykB4CURMyEdt/hmO7MJw6znED3FwMozqB5mp4EkBtwt6huiUihDMvv/1/fnLIdj9CdSdka1hRSs1pYXszn2ICw3e8BJIWqFYrXpauuHAuDQouAHmjIDeBipUeqkV9h6Gkndgw5tQG25iqSxazoE1v/aLmlggaYV5pBdtFDUNZciMiOHQlMFw03C4cSg4+8gW4yKGaaJHeWUvvPweVB6XLaammcqihRxY8wcZMK9AxA55etEOMG/BtuQ4+MFN8L1s6N1T3++lo/beJ/D4VvjDu3DB3IVEL1JZNIUDa8pkwHwCsWddx+jNb2KJTZIhs9A5CuaOhiWTYcoQ6BxmSwrHT8FzO2H963DQrLeEtNQfY1fuZOrKDsmQeQQisnKnVJSjkSJDZkD8QHJGwM9vgyERkBUm5isv7Yb7njOpULwcZYc7I1hZwMERiCisMP5PJWZKWbd0hlvHwj2zYWgEVtZquQDr3/ANvz42m1BEqvzb0/JoqQ34ylZwBg6ZxffjuGG5dI3O6P6w+SewYoZvnyIS6dQJhl8Py6eDrTu8td83wTcF0X0H0j0FqktKZci4AkldNYf+P1xrhr2O/gmwdhk8tjhyheFPVBSMHeCbe4md/L2HREF3ExDjnnj5LpO6soPGHWKJAgsTSvehYejXTexkP3gbLJ0KUVrw/z8zc/gk3LsRSt6VEQPj5TQ7s4cG8ixJYF+PKR/9NzHum6RrRMSm3sZVYFW1GNtVi3HLHljyFHx+VkYMypmKrewYNFu6xhlijXxhFXHZd/lFDYOYhD9wG/zbHRCt6jG2ux6jyCmbNw7ePwzH6mTUgIhqKVZ3A9Ulu2RIf4E48zykF20y6rxDbPS99aBvXyPK8DMj4yKSK8Vm6dlm2PWxjBqQGPc0zlRsCUQFx44LRCzpjip50aibgXNHwUs/huuukRFFRxBztukeX3Lm6x/CuRbZYig0eo10U/Xcho6WEuq4QDKLf4p93PekaySK5sG674cuqzaSGJgICybAtn0GzRy2xCbTPaWZ6pK3ZSj0k/T4ORmM2bxbjPxkyAiIoYBYvp2v7pkK+j1TNfVQ8DRs/YuMGAgvLezKHcVnL5fLUGgFMuWjPxLjni5dI9AzGrYX+jb/FKFj6Tr43evSMxDNNa/x6jUzpBu6IVbGU/OIn3WvdI3A9fGwowiGqUvYQn4J26xhl/9i536DbSx27pGKJe4AJ1+tkKHg9yDW9FimVhwBbDKkN32sUP4vkGiXEYUePLQJ7vtP6RmG02x3X09j5ecyENweZNgza7Cm3SBdvXHY4LX7YECijCj0YkI6nKz3Hf/1Gqcr6Ua0E6qf3+EXD4JAEvLTSftZsVFueBqQAH9+2FccQaE/YkgyazhcGwdb9hhouBWTNpyGypdprKyRoeAIZNwft2KxGWLPI6YbbC/yVQ1RGAchkoxr4cJF35zEINaZ3qMH8z+PPxs8gaSumolr3o+lqye9esIbayLjUJNZGZ8GR2vhA0OUoRbFbW3JeNnXnozf9iVeDPjpavmoN+tXqNUqPVar2oOlC/z7Xb4jy4bhuhV3y8fACiRp0UiiHVnS1QvRfT+2CHJHyYjC6BTfaaBhsHiHkxZ5pBsYgYh8q36rl3/5fuqKSJa7J0d6CjMgyiP96X6wGqPok0a/1asuX/MXMIH0nTkVmztPunox0Am/Wiw9hZkQyaJrl/kF9TKbex6u+bOk2/FJ+vDfP0G0Y5B09UAUeH73EXU0Vh6NNSMZKVBV59sj0ZkudHf14PC6/5KB796D2LNcRsi3evR237kOhbl5cikMvVZ6OmJ1z8KeldhxgSQvXo6mb1VEUUBg+Y3SU5gZMRIQK1vd9D7VKd7p5MUrpdsW3zxRiU7sxI1Vx9BIkKFQI8auB58Mv8qGkc7abXDnb/2CocZLNdtcLpqPe79bD5JSkKenOIT98nYljnATh7DlMwywP6LhJKVggXTb34Pc7BWlQzOkG2pEfaY/P+wXVBY2JmpuDdc7L0PU0npJ87S/B0lalKmnOIQ9NF8+KcIRcdnQLaOlpxPiHRfversF0nemrvse+WMgW9eFZWWhMFE3QNOu5pNBtL4z57ZfII5puhWeFkXdHl8iPUU4MygJVui9ieCYltc+gSTkZ2KJ1e1U94rp5ri9SREYfnG7zhcTiXc99e7MqxdI6grdkgLEdcgrZgTkn1JmEhNX2/3jTOnpRErBUvn4zQKxxHXBnq3b9PjOmZCkdsxNv2PeXhO/FLvouZxvcy/Amm75doH0nZmFhi53tooTgvfeLD1FJCHqCizXdy5ipdeICd8ukIRc3aqzL5vqq06iiEwenK/zXCQhd458bFsg8blT5GOoWTLZL6AsokysXt42Xno6EJ87UT5+vUDsWQloDJRuKJk8CNwu6SkilQUT22gIBRqDsWc52xZIfE7OFbEQ8U+3yCdFJDNmAKTrV98sivic2W0LxLXwijFYKEycV56kds3Dftf8au2Hc3T8z10L2xCIWN7t6siWbiiZPRw6RX1di7JItPkTdDy/LjTwN8u9X72WfcZ60NDl25qrKpSYpkJJKBCbxTcO+7tQ6NDoTs9+GVcKJNbTZkZjME0UgBubJj2FwoduAvHTwlcCsWdfda2gQNr88Wp4pYZXXw2vJFOHfNthpSBiz/6aHsTmGSEfQ8n3p8knheIrRLLq5MHSCzE2z/8P+qO+PHuuYYkN+UDH1UfV1jVybd2Q83/snXtwlGcVxp9d2oRLWZCStEihRcfCsDBFsAVaK2gZxbZqOwg6dQanaMuof7QVrE5nOqJTigpKBLkNLU3AohCQQAQkBJLFEkK4JZBNCBjI/bK5NLtJlmRzWefNckjYkGTTbN7zbXJ+5+vknLNp9hvme773/r5+DttiqvtHT27TxB2BjJk7FcBw+lwXcyf7JcTEOtgLs5iqWaqhPmbutHaBPDjnK/SZTmazrTgRCwVTs7q/wLWn74NzZrYLZNiEL1NeJ09+kTxBuDezuHbwv60JXxtk/GKW5tATRthhT8zQxnbExfjF1naBQP8ExUmRgEUO+A/6Af8Djel8Z5m1FRpmjJ33AEwYR1ldTOGbkCaEEFO5Znib8BDGzhuhShCWnRMf1y5JsVC0iWOB4WFdfNj/jDcjLILlUf2SCEQEEoBAzGbGPQrCIsaZYbGydKQ9JhszDLqNGT6rTYr0S+gyizVSVbEeolgnk1i+VSwUjfFZGWdGeATLmU0Py0lRIXtSlG57aDR5mgmPGKOqWNq/Pvx+3zR3QQiEcVwCsVhHqZOjtG+009gEmGUNumHXoD88Gij9kCJ+GLcCGqnaIPIul3d5gO9yHhs9gm1tSNs4CNfqX0EIiAeGAkN5xkKGKYGEUyQIRkRtbj2C5ykNVwLhG6cUhAC4bwjbOZVh5g4TFgXBkITfB4TzHERuFnGIOAwtDm6UQFopEAQj0tjs+4+BViUQD0WCYESamgEPj0A8SiCNFAmCEbnlARp4XuONSiC3KBIEI1J7C3DzCKRB9Q3UU6QLtZPiZJZlWmKB2FgLecagxk2eduqUQGop0oXq0878K9v0AbEQs+papi8Gas1w2Z0U6UJNVnTWUSQI3eNwMn2xy15jRmNFNcU6KWb5VrFQtBKuZ6Wx4lMzTHBQLAIRgRhRIAWV5GnGhAoz6vNYBHKT5VtFICKQXgikPs9hhjuviGKdXCshTxC6pqUFyOF6Vtx5hWochOXrs1hkKRZqVljl69RhotiMSlsdvCinjC6uFpMnCF2TzfUi9aIUlbZ6ms175fZPbZbvAFwyhi9j+D2M4V/OJ0872e2bVxfH2imrCy+A9BsUCcK9Sb9JnmaKY6+0C+RW4SXK6+RcLnmCcG/YnpHbmvCVIFWpFymvk7Tr5AlCZ4oqgRtlFGmmKvV8u0Cqz2QC0D4l7PRV8gShM/HnfVVx7XjhRvWZrHaBNBR54anJoc91oUbTL0o7RNohXbRD9p0hTzNNNVfbNHFHIOpypqeRq5MPEskThHaKq4CkTL+kLpzp58htF0hFcjq5OlFviRZZFS+r4v1WxSdeZqpe+WmhYwlygVydVLiA09l+SWHQc/QS45d30EK7QOquZ8Crv6GurgMslTsxo1pDE3D4vF9SF140oCrlHiVIbZYHjY5kCnVy6BzQylaeihnNdp8C6ri2EnHZT8JT0dRZIOoq/Hs8uTq5UQ4kZlAkDHaiDpPHgOPYXRq4WyClh+K5NpJbd5A8YTBz9hpwhW/+VStKDx3qWiCVtmJ49U9cVHb8MmAvpEgYrMTYyGPAi2xU2kq6Foi6SuNOkaubj06SJwxGnPXA3tMUMVAS12lUrrNAyhOOk6ubncm+HgxhcLLtOFDFt8UP4Eg4QW7XAqlOsXF196oxkXVxFAmDiUoX8P5+ilhwo/xIcs8CcWa44LLvpFA3q/cDBRUUCYMF1UnjdDPeQEXyLrjza3sWiLryPtxBrm5UFesvLJ3NYlxW3wBsTaCIidzN28ntWSC568/BU3ONQt1EJwGln1IkDHTe+Zi59FDPeknshcAFoi5Hwj5ydaP+sd5kK8PEdFpWIbDhCEVMOBL+RW7gAik70uX/pMP2pgBJVxhvQNDCu/8gj5GyI10WBt1vsP6yNx0mPEGhbuY8DpxZQ5Ew0FCL5Wb9iiImvMjAAdMMCgMvQZRlr1pHLgep14ADqRQJA423dzLfgLLsVd2+grsvQYY+YsK3CwthwnhK6ebRCODa34AwnmOAhX5CrSR9bQtFTHhRgqMTJqKhqIVSvStB1LrcguhdFHKQXwG8voVxdZlY0O1qEfCGETph8qNjuhNHzwJRlh+9CV7wnDF6m5hkYNsxioRQxt0IvBLl+8mKF00oiO6xDOtZIJW2IrjsnDP022zlTjkyYSAcmaBKjks3ee/h9sKoBFTaCvsuEHXlbf+A+zRcNdr64mrmyWxifbJdyYbZxaYW19dupKDvAincfRhO+x4KuVBHJrz1EUVCKKFK/59t7+YXdOK070fZkYBmrQ8hp1ta3EBLfT4+/9LyHnu++tnUarMHhgFPT6aMYHTUGYPf+C1QXkMZVlqR+fZyVKcUB68EUVdBTDoaHDawt62AlTFA3FnKCEZn6QYgt4z3Hu5Yg+MUCmLO+WWDIBB13di8nlxufrJZti01+ralnmbgxxuAE0aaMpTz/p/IDYTeV5cWFpzC8AnPUsiJZRhw9g/AlEcoIxgJNc/qvX3MN9GRW4VpODpxNoXBL0GUXV7xcwDcvdhtpk6oeumPvnPsBOOgtsWJSWJfIehvHmSseJWC/hNISWwmiuOiKORGnYA6ayVwQQ7jMcRhPEocv9jmqwIbajPAkrgolMRm9b9A1JUbta2tL5liZtRa9mWbAIeTMgIXH9uA7YmG25C8Hv+L2kpBbxjSm1++Y+78GoRF3MCYpxZxd/sS5U4gLg14bjoQOYqygi6aW4BVe4EV0QbcRjZ301Lc3PIJhf3bSO/I8+X/wdDIb1FoBFTD/ei7Mk6ie5zktS2GGSW/21z2Y0ictpBCPSUIUXc9ExN+uKzPfyeI1tgMHDgLTIwApk+krNBfqGrtkj8De07z38s9rBEXX/8B6nLKKaFZIDllGGlthsW6gFJGoMED7E8FTCZgvpWyQrBRp0AtWAWk5DDdQE8Uxa5CznuxFOqvYikLizDj62lJGPHY1yhlJBbNATb+FBj3OcoIwUC9gJZvNfDk0fq8VCQ99Qw8Fa28AlHX+O/PwOzYC5+5V6yfTa1KPPwOYJUqV5+rXE0twG92AevjDb2IrRlnFz+J4n3pfnnNVSyy2ixV1XLBYl3Yx7/UL6hthHacBMwm4Okpvp9C71GrO7+3BtiTQhmDUhT7S1z9XVAO1Ajuo7IgMx4W64sUGpHnZwK73wJGDaeMEAgH03xjTdV1lDEoLvu/kTjtOxQaSyBj5z2KZ5MvwoQxlDIiERZg9SvAsueAIWYD36gBUOs4VJVqr9FLDXV5UY3/zp+JSlvQjuAJThWLcOersewcRMxfEnTxBdHUeuj488A/TwORFmCatE06tU3U1q+/3gW8uhG4UkBZQ9OCy2/+CMV7groQIrgCUVZpy8FIqxkW63xKGRXVA7MvFTh8AXhmsozAqxH41lbf5uHfXQOkXjfgqHhXVhT7e2Su3OaXNVgViywswoSvJsRi9IxFfp8YFrXv1suzgTdeAOYOwlH4xiZgxwlg7cEQ3ByjJn0/Pvnmkr526eoTiLKRU0dhgT0DJjxKqVBBNeTXLgWmTqDMQOT/7J17TFvXHcc/bscr5ZUADs+UlmWiWB1klDTb1NmJkmrLugi6tN2ydUm7tVpfSrcpmtr+gdE6aVKnpZ3WaVVbJbRZtDQkYkXppBVVGCYlwFhBFAdGUc07Ba81CTVgZu50MEfzKHS0wfa99vl8//vdC77X9tfnnnN+v3OWWgwNzpyHJ/6oo6q/TyON92i0bOOKMySpqqEziFCmtYgd9W8Rn264p/zPXQN37oAf2GBPafSt7Djkhj/9LdBq9I2tepq+5fMMcaFyJ25HyGpLQ2sQoeJqKyV2sTmiYb9iYqLxJ9+Ce62wKVlGjUlbf+AxSgzbzvvX/Gd61L9x2nfTWxPSdRJCbxCh4upvU2I/ASTKkBFJTgyk099xC3xjG+RlyCP6RdSFt78Lb3QEygGcI8tOMKZmcdrvpbcm5AW94TGIUHH1jymxR3q54nVFpNTfvyvQud+UIqORR4xECVPUnYdXHFFYSOa0P0RvzR+u4j/o0CBxaSZurX8Ks80ekuHlCEqkroi5lO1b4ZYiKCsMdPBTkuQZocU1Ce8MBsqO2wegtT+wa2wU4meiqYbWyqeZn9KiyyBSXzp2H4WHXow2kyyXmKHPz4CtOVCUDddnQqEZNqdDVhpkJAfSXa77hIdO0Ue4MgOejwJfeNESjH0Y2AVYmOLiCPxzDKZn5V9ENX5cxx/gH/eFdW3N8BskLu0abq3/BWbbz6PdJCsh3nDxOJaRsmSQBNiQAHFB74Smwcx8YAX0YIN4ffKMmMOPp/MELbb7mZ9aCNFr6MQgMdaSKF21Ai1H9+O14TZHaFJN1sr4nzvJsGlcV7hThhSKjzHRVE1r1W9ZmItI0ktkf73H61vwz14iy7bbyPMkSiGRGMp9jO7Hj7IQuXUKI2sQceNux9/RFjOA79RrRaIi7IhJwAP01rwaSXNE3iASt8OJRjNpZbu4NjHGc2pFTm0MS6SP9P2qit6av8hQJDFF+gL+R5nWG7mtqRETN8iQIobQGKTFtiuUuVWfFn090og3RmRmejrPypAiRhCfeaOlVE/m0M8jVjC+yTlGz9axoVAj1XKb6pdEfb9kYbHYqe27jzAzqLspT/0ZRMjv1Rg97cDn6WLz12/HRFJYX18RHkQN+UX7AboefQG/d9lBZZDVDSL5sLUPd9MpNlYUkWCOwTq/KNblngba7q5kqFbXm+mZ9HhRK2r7qcPk3/1rNV9i+PmSBUZe+xlt9zyrs+syYAsSrNG6Vi47G9hYUUZ8utp0TZebrv0ffeRq5u0HxRBuvQwpg6yXQeQKjsMnj7GhcJ5Uy1dVa2KY1sTHyOmnuFD1IJ72cRlUBllvg/y3A9+Cp7OBtJtvIMH8eXlIoTsWmJ34K+3f+w59T59Z/OwMhsloF/wxlf7uHorErnioGXh9zcBPM/D8j+h69JQMGBHjG0QuMWT55ZPkVh4GEmRYERFmGat/jneffQG34z0ZVAaJpEEkeftL+OJvjpFUsF2GFGHEO9xC908fYbSuW4aUQfRkEEnR4b0UP3mEBPPX1Ex8yGfiF5ibaGbg90fprXldBpVB9GwQyZaDFWw98jBpFrEEaorurs/YeJnqeY3+Z55jqLZznf6nMkhYDSK3iMveu4cvHHmMVMvtYn0VeUjxmZhnqucNXC++xPDJc/gmNYPehzLIokGClWkt4PpDD7Hl0EFM5MqwYg1ojDJ0/FUGjz+P2zESTbemDCINIknMv5bCH+7nJvsTmCiVYcUKaHRx0f4MrpdPMjuixcAdx7hBhEGCteVgOdnf3I95TxXx6SohUiRE+jx9TLx5lkvnzjBU2yHDsYgySDB5d5Vz48MPkGU7EIOdetHpfgXXyy8xcDSmTaEMsppBJPFZcWTvtZJbeQc5lbsxUWzItJxPlh+Ndxivb2bizUYunXsL7+C0MS5dGSSyBllOpjWXnH37KPj+PhLNOw28Sr2X2Ykmhk80MP56A27HqDygWBllkLUYJBjRumR8pYz0snIybWWklVUQn34T6K7q0YvP08tUZxvupi48nR1M93dxxRm7C5gqg4TBICspMd9ExpctbNpRTlLBNvLuuhkTwjQ58pQQ8z4a3Yye7mFm+G0+uNDBv873xOKokzKIHg2yGplWsR9VLgnmHFJKsjGxmfisjaRa0pcGAZKXHtdEgmV8UFqMWKBZ/NLPATOi1EhUw3C5Zwrf5AdoTOJ1vY/XJeYjxnA7VN9hWd9hvfSfAQArZhowJNfEMQAAAABJRU5ErkJggg==" alt="" width={18} height={18} />
          </span>
          Runs on Solana and Base. Solana prices come from Coingecko.
        </p>
        {/* live receipt */}
        {receipt}
      </div>
    </section>
    <section id="where">
      <div className="wrap">
        <div className="section-head">
          <h2>The same Bailey in every app you use.</h2>
          <p>
            Connect it once and it turns up in Claude, ChatGPT, Cursor, or whatever else speaks MCP. Sign in once. Your
            two wallet addresses stay with your account, not with the chat window.
          </p>
        </div>
        <div className="rows">
          <div className="row">
            <div className="row-copy">
              <h3>Your wallets, not ours</h3>
              <p>
                Ask for your wallet and Bailey makes two, one on Base and one on Solana, tied to your sign-in. Nobody else
                gets your addresses, and you get the same two in every app.
              </p>
              <ul>
                <li><span className="bullet" /><span>Made the first time you ask, reused after that</span></li>
                <li><span className="bullet" /><span>Every buy is signed from your wallet, not a house wallet</span></li>
                <li><span className="bullet" /><span>They start empty. You decide what goes in.</span></li>
              </ul>
            </div>
            <div className="panel">
              <div className="panel-bar">
                <span className="app"><img className="app-mark" src="data:image/png;base64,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" alt="Claude" width={18} height={18} /><span className="who">Claude</span></span>
                <span className="spacer" />
                <span>Bailey connector</span>
              </div>
              <div className="panel-body">
                <div className="thread">
                  <div className="msg"><span className="from">You</span><div className="bubble">What’s my wallet address?</div></div>
                  <div className="toolpill">
                    <span className="dot" />
                    <span className="name">bailey.stock_wallets</span>
                    <span className="time">0.6s</span>
                  </div>
                  <div className="msg" data-role="agent"><span className="from">Bailey</span><div className="bubble">
                      <p className="bubble-intro">Yours, created just now:</p>
                      <div className="lane"><span className="lane-label">Base</span><span className="mono">0x837b5b33279f586315A6d848C14f71902226B27D</span></div>
                      <div className="lane"><span className="lane-label">Solana</span><span className="mono">G8NGjnUMTyF4RdWeCLf3emwhy6JfEsMh7td8SnFQ6oGY</span></div>
                      <p className="bubble-note">Both start empty. Send USDC on the chain you want to trade.</p>
                    </div></div>
                  <div className="msg"><span className="from">You</span><div className="bubble">If I ask this in ChatGPT, do I get the same addresses?</div></div>
                  <div className="msg" data-role="agent"><span className="from"><img className="app-mark app-mark--xs" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAMAAAD04JH5AAAAaVBMVEX///8AAADw8PASEhLa2tpDQ0Pf399JSUnz8/NYWFj7+/vt7e2AgICpqan4+PjDw8PLy8uYmJh1dXW2trYkJCSgoKDR0dFlZWUZGRm9vb0sLCw7OzsMDAzm5uaRkZFRUVGJiYk0NDRtbW2Ij3fQAAAICklEQVR4nO1b65aqOgxWRECgXAUERcT3f8itQ1uSXkGdOWudZf6NheajuaeZzeZLX/rSl770EoVB8N8xz8gtLpqmiK9Vmvw186htdltAu5H04d+xT2/HrUxx9kfs3ftFwf55DIe/UIgoVnOfiPy6HFzfxH+7Lfrf5d8K/C6nkyCPY73ZOL1XxkVR3PK2jz5qIOUJsBoLUrZp1pYkHiGmMvcBqO5euR/jn4J9b978baGTHQxi6Yb2M/xrbnw+kRfvJtX4CISAH/QtUiyHqco5cIpV76wjdspHtcPpCxP/B6Vv8i8Zf6VOhXln4b/d5m85iX4/7dIp+afIPezGIb4SksfNCM1m27wDIJ/2OKn4u0gBD7k3L0WkABje8dV0i6tiKYbatyMOXg09AK94mX81bXCWFgICXWGnArjpG/5A/CL/hJpAKS6kyAPFGqcXVlwOL9pCNm0wCMYcNZD9YEgIMvbQ+bVoRW0wx+xzyH4ve0dI3E3dXwJAkwCEvkWmd7V5OsKe9CwPyhR5VAU78KN7BtwvS9KA24tHkBCuZ7MjCWKo+4OkWS4hEiSHQr7Ua9iHBLhYLuUE6v6xFF1sf3+kzEcpZLFsRmmqGiqRnDl0Mv+2y0U+XDePJc6GQgr7tJw/UvPtlll5Mvu2g2T5LVCOAa+Wwj426sUElL3osAXZ8jPhnQLp/DoZSPwlAIUYW3o5Z+9gpk6Xl0VFb5x3uSgBXASLDiqJ/ZOOGYdQT7/4SxKDYBblnvhKADsc98qzyJrLgWmvOxWU4wJflMwJ1s1h2ZgJgIfCwja/okO4TvZAs5rjAk/AT/P4dDJWAP1N4hfFqH5un/oSTRud7CHRYe+dfvTcBqBCp3+nz9VIi5vHZwfTMV3sSToz9HE6LCOAMEXsfXC+7QhX4n5TLASQsfyBbmYCUKN03McpS5RDOZxIA47VQFwDWfzXA0iEXoWUcvVIOSc4ViX0mNiYL9cACBKCFO1JnRSaaqluHG3Bm6k0Pyk1gFPZiFs/qRBdPc5bH+Rb+G+oBsweUw1AS7H4hSEWlC05Z1X4LCkrgGNFRvBnV4ltCVS72ABQJwbKGBuA4pETBMgXSXESGas5fw3v0lNmAEzoHoqFdynqA3eVi2uQaBiG3sIE4NzOap/uoVhucqrGF02G6E4KAysIPYCzcJoEQtgRMWHgTaazISDSoD0A/FoAlWTREUoKGlEVUpbjGpJzCuAAftIAKJSf4UHffLkLOWvGDFIfD7KlAHaaaj9EXYmtkDYzIz876rfXANBsEQj+WQhQzFy1tsh04GMAHl8Lld6hu3W6arKePLcPDpi+wkS+GgD2zkwIUrOBEk2HYcykAFisXQbAr2DjrANKR011rwHgyN0QFlBjbwWAfRLAdOQynzg7Ap0voB4VuEsedkeyAsBjuQYBe66HIno0OjUkkpKAYnTM1gB42NTA3gRZQI5FKhJLiObkOYJqde2TFQA2AStJgchpoX7QuQJZSTLo4k/VsAIAFznYzp1koK2QGGZQPwQ37N7WAPAuIoCABlxdTOzpiaPOqivllosB7EQAzKy0QZlFtAr9mh4+DUBbH/TjVgUxIEgOlmD0DgBud6NwSEEB7eFuDMfviGCzGTQINhlqzZsSEgOAcLAC4BdUEoKkhDm+ISUzAOin9FR9+UJpvqKTu6BXGGVQUgqzVQOAdjJMsfeNac7tzpW4hrIuTVpuAkBVzFKggABwrs0Vp1yYGAEE9GVjdfAg+Jly/olqMaE0swCgOZfBCmUA2+4qHoIjfvJiADRGW1u2A97w2IoVp6e8q2xaiyNitye2+6NI6vs1ohxC3AT6+SySJGZXnLAkxdYyrhV3wVLlv8FyOD4FZYkFrAN+t00WsIsq1DIfBcfTIjlNt2ZmAC47KuvMSzq9V4Qu6sTANpyHjNGnWxoBeMxV2m9uKIAmEAMxM0ncHp1nCkwA6pE+ftFWZjOASQQ/iVuAhkfGH9dYwjQNVoAGAC134uYmyQ9RJfQnvUuuUCdPpBzBn7sCenUtgGg223jBbAutkDpme7V2QuGAm88aACPAPCy5Rg9paONKF9bjVkEn0UGxJFQAAMhfdn/byNKSLyWOuXiYiSYjmqlZOE9ClRzVkP0V7yX3wmrmGcS0fJbY0nkWFrSwwQT3+YMGiT3wGdzTuZi/lF3oiXISb9nY1JLcl47yk4IRArBqoojKQKqgkvK8u3SV6EpClC3OVQ0cwFo3blfTI1DEzTqTDDnFYWE2NJ6pHcq1k20sBV8wKxkVUNXOUDmo5VSe3fuKxNRQvKKU2SPj8JGcHe0xLiAWhPZmz0F0YeFJNL3WtaTM5DG12pl6u0j4opdxptVu1djCTDwKnnThy0XVwEG6k6TNhtdmVzYwNRa7vhPhITapPc5VcEH41RBIh6SMsEe3ZkeVnrHzeZk/k+EPjTGYTQnKGIWmRpXlppd3D2CupakudE2cE3Itzrhp5CsvpJkT9N+ap0xss5IPHVcPK3In/OY0ZagejZipUH8gv7B8fYqPUWQ8hGOr+v6I91IWjWzYqB1MEO6ymyG8WdGtnx7TQDDNrR6yaPYBQQ+bKC/6QAW5VbGfY15XEDTq3TVXUqZpW5IcllLdu+O8iJKo91ISF1eSef0juNfioeykYffPTZYryTbOfP/1/3kI5RkGQKtToJcgxDrl/O3/duDkKrtFxUe1z0I9GbEkxttf/tvPDyVpdTscDk0R33Lyy6qvJcdxgr/+8C996Utf+t/QP2HAaigVBPa0AAAAAElFTkSuQmCC" alt="ChatGPT" width={14} height={14} />ChatGPT via Bailey</span><div className="bubble">Same two. They belong to your account, not to this chat.</div></div>
                </div>
              </div>
            </div>
          </div>
          <div className="row" data-flip="true">
            <div className="row-copy">
              <h3>It finds the token, not just the ticker</h3>
              <p>
                Nothing is hard-coded. On Base, Bailey asks Coinbase for its list of tokenized stocks and gets 497, each
                with the contract that actually trades. On Solana it asks Coingecko for its xStock list, 107 today, and
                takes the mint Coingecko gives.
              </p>
              <ul>
                <li><span className="bullet" /><span>The Base list comes from Coinbase</span></li>
                <li><span className="bullet" /><span>The Solana list comes from Coingecko</span></li>
                <li><span className="bullet" /><span>Other issuers can be added without a code change</span></li>
                <li><span className="bullet" /><span>If a ticker matches two tokens, it refuses rather than guess</span></li>
              </ul>
            </div>
            <div className="panel">
              <div className="panel-bar">
                <span className="who">Solana catalogue</span>
                <span className="spacer" />
                <span>107 rows</span>
              </div>
              <div className="cat">
                <table className="cat-table">
                  <thead>
                    <tr><th>Symbol</th><th>Mint</th><th>Price</th></tr>
                  </thead>
                  <tbody>
                    <tr><td><span className="stock"><span className="stock-badge"><img className="stock-logo" src="data:image/png;base64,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" alt="" width={18} height={18} /></span><span className="stock-text"><span className="sym">AAPLX</span><span className="nm">Apple xStock</span></span></span></td><td className="mint">XsbEhLAtcf6HdfpF…RLJzJp</td><td className="px">$341.35</td></tr>
                    <tr><td><span className="stock"><span className="stock-badge"><img className="stock-logo" src="data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBwgHBgkIBwgKCgkLDRYPDQwMDRsUFRAWIB0tIiAdHx8kKjQsJCYxJyUfLTUtLTUrNS4uLiUzODUuNy0tLisBCgoKDQwNGg8PGjclHyU3Ljg3Nzc3ODU3Nzc1OC04Ny03NDg4Nys1KywrNTctODcrNSsrKys3MisrKy0rNSsrN//AABEIADAAMAMBIgACEQEDEQH/xAAbAAEAAgIDAAAAAAAAAAAAAAAHAAYBAwIEBf/EAC8QAAEDAgUCBAQHAAAAAAAAAAECAwQABQYHESFREkETFDFhkZShsRUWImJxcoH/xAAYAQADAQEAAAAAAAAAAAAAAAABAgMEBf/EACARAQACAQMFAQAAAAAAAAAAAAEAAhEDEjETITJRUkH/2gAMAwEAAhEDEQA/ACWpXoWKzTb9cW4NuaLjq/XhI5NKLWWeGrFGQ5iu8AOkboSsIH+dzXStqVrzMpVYPVKWzbcqUnTzizp+81tYsGV04+ExcVNrVsCXen70vVPTG2QfqUj4xytkWmIq5WSR56EkdRA3Ukc+9HFPWxYyRGqcxoypjMWHA9xxGtAL6gopUR2HoPjRHd7rLvM52bPeW644onc7JHApgy0Wi/5b3CyIWPMNhaQnvodx9aGJkV+BKciS21NvNKKVJUOKnp+ds8ylvEmrQcVjQVmpVpKK+SeJpBuC7BNcL0Z5BLQWdek9x/FUvMO0JsuLp0VpPS0pXiIHANWfJCxyZWI/xUoUmLGQQFkbKUewrfn5B8K/QpiRoHmikn3FZxDVwSrnZ3lIwniWbhe6pmwlapOzrROy00qO4gy+xm2ld5bTFmEaKKx0q1/sPWhGpp7VS2mWc/sUunaNH5Py1O4ug+YrkjDOWMMh52ehxKd+lT+o+FCmg4qaDil6T9MO89RhxHmfbbbERbMHMBDSFDqdSnQAd9B3rr5qX6z4kwvb5MGY25KaUOtvX9QBG/1onrGgomkCJA3Wf//Z" alt="" width={18} height={18} /></span><span className="stock-text"><span className="sym">ABBVX</span><span className="nm">AbbVie xStock</span></span></span></td><td className="mint">XswbinNKyPmzTa5C…SSQoie</td><td className="px">$290.97</td></tr>
                    <tr><td><span className="stock"><span className="stock-badge"><img className="stock-logo" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAMAAAD04JH5AAAAJFBMVEVHcEwAAHUAAHUAAHUAAHUAAHYAAHcAAHwAAHUAAHUAAHUAAHUKtGj2AAAAC3RSTlMA9p4WKKxQBIHXP4ncCoEAAAG2SURBVHic7doNdsIgEATg8M/C/e9ba+trK1SIZlifzhwgfCGQwJJtYxiGYd4+uZqlEcnF/QWsj9iiC6jVWKcLOBGKMqCaqAyoNWoDvp6CJkCSLqDWrAwwJin3wGcX6AJCUgYYrwyoRRuQ3x5gt+SWpYQeYGmyUQZsTR+sBpTrLlgNcNqARAABBBBAwNMDnI9Hxu8C+Bia9cKDCWke4LIc3PouQIpH3/w+QLKI5ucBqbNcXQlA3f80ALc3mQN4WPuTANQAmAV4yATcAYCNwEmAA7wAdwGAQ3AOELUB0ALFDAA5Bu8GmHBQ8l2ASyEfkRkAsv0pAHSdOgNAdsAMwDQr2dUAN74MAQQQQAABBBBAAAEEEPDiAOjGpHN2vHZr1pTkOoCMBDT1mN72vIyvc29KU5LrFSgEJohtSbBfopFgAQm9iiS4SDUOuEw3TsYWKseJ2FLtOB5brB7FiHuCn0pVn8H5laM4EcP5/YQ8s7mdy5dXbSZ+f/dSUhqHP0Vh2NHtzfw6TFD5uffqLKHzpYRGrhdep4Egy2aDkeYo5WyIdoVBxMZ/V97JeXjczXV/r2cYhmGYF88HJjU3bg+lUCIAAAAASUVORK5CYII=" alt="" width={18} height={18} /></span><span className="stock-text"><span className="sym">ABTX</span><span className="nm">Abbott xStock</span></span></span></td><td className="mint">XsHtf5RpxsQ7jeJ9…YvULr7</td><td className="px">$105.55</td></tr>
                    <tr><td><span className="stock"><span className="stock-badge"><img className="stock-logo" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAYAAABXAvmHAAAEt0lEQVRogdWaz2tUVxTHP+ecO4mO1FYabbDQ1NZFabFCK7gZM4u2Ii7ahURo3VSMdie0tatuhtK/oAXrQowKSUURtD9AFwVfDBqoZGNokaho02KIMTOJo20ymXe7mExmErSZJjMvmS885nB58+Z87j3v3nvOHdvOoV9fJRFuZNvDt3h38jcu5agjyXY+94J4xe4K0gMaKBr8xNcDS+1cJZoGUBRFCtdjxUYE7QU5Mo6/fInU1FI7+jQ9CQDFKLYp1m/YUZALDay818nB8aV2ulyVACCYF2zI0B6Qbkcs+IsHvy+HkakQoPA5bU8Ydl9wfYoeUxovHmfvP/UEMGMrzit6W5DjRsPZGDZ0mI8ygvg6AZh1pUF7HBY4GgIhfv1bdk7UDUCp3U0aOqJYv+JOeBrO1hKk6gCGK4fB0GFwHTHcKYcO3mQ0c4bd+boBKD3DZQ29oliguCBL9lo1RiYygJLtcoqOGrFbwElH5vsUOxe8tsh7HLpsyEZBmwR1EQDM+p7hMmBdDcS6YuQHWnjzwW6k4hCTNlIND8m+DZZUNKnoVsHWRAdgCA7DsoL1FUIsFijZ3i/Y/GhegJKZ0neYWLMK95LHdinsFXR9VABFW7G8YmnFDSrWKYRdn/LyvQoAZutjUivSuA8M2afYG4I+r1hjrQFk+p6CbRixMUXOC65jCm7EuTvyCVty8wIU1cZpy3Nns0DSYa2KJgRrig6geL/LKa7PoYHHuo341XZkdF6AmQAjpXd4dnUOWw/yvqAHFNsQHUBxXTGvuLTh/hDsXMUATwK6xYs7DNln6BbB1gq6MgKAWe0LBiiqjdP2HI9f89CquKRiSUGb6wagJC976HxmFW6tITsMt1/QTYppnQDMVhunrZkVCUXbCy++rjMsXjcARaXwOsYPrxjxbYokBWtVrKU4MsseoFyHuLjKEX9B0VaB/YptNcwWA6BRAtRCrtY/MDeEPFOtHmsRrCqdVzOAwkvsEml+bldiiZD8OsHi1Y7ZKgLMnUZtP8gmCBUEqdHrtmiA0kJ2Ynoh80mQZo+vmdPlWjBAYSvRvMMY3xdObyU8fmU1natEFQPM3czdRA8obABPoQjko5qTvSBpQf4AOTcvQHE7fR2SjrBVISFYU6QLCACSA+kTCEJ8txC72o6MPhWgmNDkGZhJaIBGTwVJRFUlY+DPe3zHBLkbNiehKQMoTyllVxr2CuF6MHx04YEgeYE0yKAgnZ7JroP/kVK6UlL/d1LRZEi4VbA1Ufe0QNZDn4fAo4FnvPezCpJ6lyH7S6GsQhPgliBEMh66FO2KMTXQwuv/q6ziBJ+IZsaeUQ78qCC3POFJGF5UYavme6GiPGSBK+ADkGCMTFVKizUHEBj2SIdDTjlk8CYjVS3uVh3Aw6TCiEC/wIk8rqbl9aoBCJL20CP4QLFAiF//JoIDjkUCiAdue8Lj4M7G0KHDfBjpEdNCACYE7oP0gT8G7mJH2SHfd+yponvzq0IA8R4ZAno8vhsk+JPhZXHMWglAv8JRCC84GpfdQfeTAB4DI0BviD+SIXf5El8ueU8/TdMA3gN3wfd4fOAJgx/5qi7+7OFArnn0SIgEq1kxdIbUIyCyWWSx+hdNCaTXhvhqOgAAAABJRU5ErkJggg==" alt="" width={18} height={18} /></span><span className="stock-text"><span className="sym">ACNX</span><span className="nm">Accenture xStock</span></span></span></td><td className="mint">Xs5UJzmCRQ8DWZjs…AB1JSU</td><td className="px">$238.02</td></tr>
                  </tbody>
                </table>
                <div className="cat-strip">
                  <p className="thin-label">The mint decides, not a ticker a model typed</p>
                  <div className="code code--line">resolve("apple") → AAPLX at $341.35, then the gate reads the pool</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
    <section id="data">
      <div className="wrap">
        <div className="section-head">
          <h2>The data decides whether the trade may happen.</h2>
          <p>
            Most tools use market data to draw a chart. Bailey uses it to answer three questions before it touches a
            wallet: which token you meant, what it costs right now, and whether the pool is deep enough.
          </p>
        </div>
        <div className="rows">
          <div className="row" data-flip="true">
            <div className="row-copy">
              <h3>It would rather refuse than guess</h3>
              <p>
                On Solana, every buy is checked against the deepest pool for that token. At least
                <span className="checked">$10,000 has to be in it</span>, one order can’t take more than 1% of it, and price
                impact has to stay under 1%. Cross a line and it refuses before signing, then keeps the reason and the
                numbers.
              </p>
              <ul>
                <li><span className="bullet" /><span>Depth and impact are read for that token, on that buy</span></li>
                <li><span className="bullet" /><span>$2 a buy, $10 a week, and a $5 ceiling nothing can lift</span></li>
                <li><span className="bullet" /><span>The model can ask. The API decides.</span></li>
              </ul>
            </div>
            <div className="panel">
              <div className="panel-bar">
                <span className="who"><span className="status-dot" />AAPLX passed the gate</span>
                <span className="spacer" />
                <span>read at 12:08:44 UTC</span>
              </div>
              <div className="panel-body gate">
                <table className="gate-table">
                  <tbody>
                    <tr><td>Pool depth</td><td className="val">$465,722</td><td className="gate-limit">floor $10,000</td></tr>
                    <tr><td>Order against pool</td><td className="val">0.04%</td><td className="gate-limit">ceiling 1%</td></tr>
                    <tr><td>Price impact</td><td className="val">0.00%</td><td className="gate-limit">ceiling 1%</td></tr>
                  </tbody>
                </table>
                <div className="thin-pool">
                  <p className="thin-label">The same buy against a thin pool</p>
                  <pre className="code code--line">pool_depth: $4,120 pool, floor $10,000, order 2.00 USDC → refused</pre>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
    <section id="rails">
      <div className="wrap">
        <div className="section-head">
          <h2>Base for breadth, Solana for the long tail.</h2>
          <p>
            Plans, caps, portfolios and tools work the same on both chains. Every answer tells you which chain did the
            work.
          </p>
        </div>
        <table className="rails-table">
          <thead>
            <tr><th /><th>Base</th><th>Solana</th></tr>
          </thead>
          <tbody>
            <tr><td>Catalogue</td><td>497 Coinbase stocks (AAPLc)</td><td>107 Coingecko xStocks (AAPLX)</td></tr>
            <tr><td>Venue</td><td>KyberSwap / 0x</td><td>Jupiter</td></tr>
            <tr><td>Price</td><td>The venue’s own quote</td><td>Coingecko’s pool price</td></tr>
            <tr><td>Extra gate</td><td>—</td><td>Pool depth and impact, from Coingecko</td></tr>
            <tr><td>Signs with</td><td>Your Base wallet</td><td>Your Solana wallet</td></tr>
          </tbody>
        </table>
      </div>
    </section>
    <section id="install">
      <div className="wrap">
        <div className="section-head">
          <h2>Point any app at one URL.</h2>
          <p>
            No API key to paste, and no developer account to create. Sign in with the account that should own the
            wallets, and the app is ready.
          </p>
        </div>
        <div className="install">
          <div className="steps">
            <div className="step">
              <div>
                <h4>Copy the endpoint</h4>
                <p>This is the address your app connects to. It handles the sign-in for you.</p>
                <div className="endpoint">
                  <span id="endpoint-text">https://bailey-commerce-production.up.railway.app/mcp</span>
                  {copyButton}
                </div>
              </div>
            </div>
            <div className="step">
              <div>
                <h4>Add it as a connector</h4>
                <p>In Claude, open Settings → Connectors → Add custom connector. In ChatGPT, Settings → Connectors → Add. The tools appear in the chat once it’s connected.</p>
              </div>
            </div>
            <div className="step">
              <div>
                <h4>Sign in, then ask</h4>
                <p>You’ll be asked to sign in. Then ask away: “what’s my wallet address”, “buy $2 of AAPLX”, or set a weekly plan in your own words.</p>
              </div>
            </div>
          </div>
          <div className="panel">
            <div className="panel-bar">
              <span className="app"><img className="app-mark" src="data:image/png;base64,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" alt="Cursor" width={18} height={18} /><span className="who">Cursor mcp.json</span></span>
              <span className="spacer" />
              <span>same URL</span>
            </div>
            <div className="panel-body">
              <pre className="code">{"{"}{"\n"}{"  "}<span className="g">"mcpServers"</span>: {"{"}{"\n"}{"    "}<span className="g">"bailey"</span>: {"{"}{"\n"}{"      "}<span className="g">"url"</span>: <span className="y">"https://bailey-commerce-production.up.railway.app/mcp"</span>{"\n"}{"    "}{"}"}{"\n"}{"  "}{"}"}{"\n"}{"}"}{"\n"}{"\n"}<span className="c"># or from a terminal, no client at all</span>{"\n"}K=$(curl -s -X POST https://bailey-commerce-production.up.railway.app/v1/signup \{"\n"}{"      "}-H <span className="y">'content-type: application/json'</span> \{"\n"}{"      "}-d <span className="y">'{"{"}"name":"judge"{"}"}'</span> | jq -r .api_key){"\n"}{"\n"}curl -s <span className="y">"https://bailey-commerce-production.up.railway.app/v1/stocks?chain=solana"</span> \{"\n"}{"     "}-H <span className="y">"x-api-key: $K"</span></pre>
            </div>
          </div>
        </div>
        <div className="clients">
          <div className="client"><span className="name"><img className="app-mark" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAMAAAD04JH5AAAAGFBMVEXZdlbaaUTab03+9/X67Ojz1s/quKvhlX9bn3iyAAALz0lEQVR4nO1ai5LkJgxEsjH//8cxerYwnp1UpXKpyrJ3s2Mbo1arJTDe1n7bV238aQD8pwH8sfZPUP8bvv9j+436b/vn21ZV/6bU/guqIm5E9AcBXP3s/Xrjgl85+pm8r+il65TWt92Zr/EO4Svj/DhdzvA4rfWNHRo9oD1uzUN+vfJKQp4/ow1e71V0R/9eIG84XlF5AGa7aO1MXS4cF+N5zi94nuOY6zicDOLoetpMaPM+wWyE5+nb00CJCF4Ja+xIoSEDQgHDMHQdL/LAMRkdqkKRI4BTrSvJ4mT3RKj9qN8ADg3BDsLHU5V2rrgQC8TgGIy3MNu1w9TB6enDJu/4XU1CJLKhCDq7mvRfAKMkWqihKJ288RKdx5CumSzXaACAc1CR0jQ+YzBSQXLPdbfBm9HdcgiiJAGX795QhjPj3QmOJDjOAp1v0o4zUK0e+c0AIW3WPPFvSEHcLOQcSsBJBXe33KAkFalgtIUBXdMgTEEQptwijhNA8hLW3L71LdHBkgAcMF4u+aq3lmKUtmYZkB9JAr2Vye1HELgt9jHunGb3glXKHhRoCKwORRLMD7V/RHZydbhYfTpsn0TsgVKgYkmLjsZbb5ynj0PLg56N2qgMIMFpwwZfQw8Yxt04Y8egw8PcYqlDh6IKd8S+6vKAFQTb6Ix21kCn+DXv+qAUaZBtKjDYXTXQ0X4ycMDU4STU9HLdNMAHlUeiraBvaZ3m7aEqkPAoAJsJ2O88XAJStTDnoxyDAlEILZNOdN8T9Rw72HVcTQSgupyDDLOtEUigyDIIoa0A/PcZWdeHkyjZZT9JrRxZErAUIA/AcWpgQGDx7VEbqh5l9gkIg1RuSoxjMGaG2j8tAC5Jg5EKCx9lKOa06F2gDnCd/u74gg4Pc1k5vwvhPDh0ivTrCH1JsyxDNfxLLrJOPj7V9/u5RGTYwr7mHYvJu8mSlEbwIzB0hQAhhlLEaa85wcqN/UYKxBdurVIgxf8+cXhWODwvApkpai5JcEhajTjx6XXJ5jsIuAy6vdExLOtmk8e1rkeTbP0eqdopfK+F1x1t6b2LIiJ0/5SVqIZhJsIQ26GC26gcJxmo0vDPqEWP47CBaYjHtFXCcGgYpkVjYE50pN9PEvsnQBjUYrSIdUYgzXKAhJQ0Rnpa1xnAZG8QbgoMQL9Xf0lNVqCwz8yAJT13RkB9URCnxgcQMMN6u+VR18jT4VBON689KSWW8nIPmZPpvBJ4s9ct7O7FVz27EYwj2k2Jf+l+ThH45BxuqtvuoUMLJElAY7wiWjycAK04IjYzxs0S4grb8n8QxjXyD7Qe8YGzATQJkTD0RKBhiBAcwyLfE5NXhXTSHaqV2MPfgJIWXIRk7t/EV2pbxJ8UXBCPFGePYUoJACORoB6aFiRATsaMPUnI+lMMXo8zsyhQcYPR0WSkOB3ShFIFF4yEDYQNqClNtDLv1wYJnuUP0/CRNBGUWZpfDS6IejqjprmNcfXeR7AN6B5zNEQmRclzj+7aBuHZhi2n9dl0XFf3UtYHRD5VUTMiKAGk+s1J+KF1cuPTbcmcaBc1dBOysX4p+kkcRA/JbULA6ne3SaJMJ/FAk8NCrsLkzdV0tLni+ImAdl3udzV/ymNaBdBQhAgIljFZHGZV+oYE8VySJp9PdEanUpywFKCTcxfcE0eFxPFo9xUJsCpI9u9qeekzQrCbesB46xPR3S7Z4ZhwEo0g5J9JsHVBzmG38bs6RX0o8zO6L09kvgjQNcAJgBzO+NF8Vu65xT2aloOnx2vBnMmOTwQOJMcWMN9RoKxPwGyV4RnwoD5CYhQ8IHxVglbbq9trhV/OKQdtWY/7Q+a5n422zRyPNcHDKJx75DrNPJaWa7G/0czz1bMl2R8hwIumd8m8Ie3S1gPXu321XrKYQoCwFlopKMGhzBYpA8/BPmaByvTqBntI6ngOPxkpMQCiFgY9lA1m5q+jorlzET3GfQnMPlgRoeujKM78XeaCQzYadq59QkJ5VpOZPldikwdsktS5iEqsd1SDPTj0AJAsDj+0nhPxFkIrQvhIt62Hsd16/Mz+IY9oshowDGvr67K0AgCC/FtCmObR0ksmzK0Mkfxkok6Ip73VqV6mLAiMUsElZzz4+jnoLRb3k5PXAQsHAqDqGUFdoHIljRtP8mTgVfHiV/vKgY9zo5CFoZkfj9HBemJocZUUwhzlsB3h+XE/E5v9vuKQCbiR8WZcsKyMxXwLww6lORlRH60XRR/R3umri+l+rMv4XM3bIzR4SRJAajCiOqsFOoJNWRQIOtrzQExLdzXhWJDYoym6HwicAffJzddqq1fsQqsCMB59evY9EmLdi5BNEGXi8uAc3R/gho0av6K1OLZnBOiggCnjInUXqmnXhx7bKOsWitP3Cm9Iw9iy58PQOqJBvQcDBLy3YKysTuZO3QRtVqfWVIsncezOtZGbhPyEEFayzDVUZGGLWtkmm+klMIfRPVnuwYTtjHTy3WpBYI63JIBiVrEYiK9tZUgJ0e36mEgscKdvgjCx79L6Nvo0G+81OhWui4dmaZIcNSB7S6CVfsdg7jPHdrhoPKCMeAxqlK/TKfz12uosuOLJ9daUBtCuLtANwiC/0u1pQUr+sB1BwCV8+OZeh8IrU7t7j88o6q7lJHGCkPW5mL8a+YRw2TQ78kgBNJ99lZDUTVS2LICUlTINZ1AIGejyxiSEEwNLP9s616qTr+qkVMUfGxhykGCNeKZ8zQLyfdqruWrvJHT7Kh+Lx1A08bK0ixn7w5Jcg8DvrIvivFtQ90My8wHhXtO6+2LDAGgA9EWi1AOpGbECugDBmWU5BOhMwLaVzN5Zr9zjWEwriivtS6D0JdqpDuAb/uaXA0HSLF3Jy4CvHYClsEmpGAUW2tYB7UWmJKRqKV+0KZfDHjKHF1tHgoUvBW78E1RoiqkqBaAlQYBq1HvcmVvrUqXus/bmCdZBbkGef5ooKUSa/pPqgQhYibo0yNOlh7v68wjCXMfNXG4RcUhzS7bmN0edbqGXFsiIY+fiMirvD1XERQ4YXnB0MlFP3jrUX1+f+CBgjgyEaS+SQq/6a7wru49Kt/y54XkCTjVyaRn3/9aVY9/Co05esbxoeLhcgFIWu6PjAsAd8HLU9RnEI9kixui7pWE+9AodOX7+m2uQeJNt8aJIuwGrPtWFUdAstll4OQKa5dE14H2ReE+LOWxPNZkLHEmWWMmWMF2rUYuI+z0ehYwyPv1nL9aQGv6bbLMf5DHFamlg5WD4wwMbxYyCO5wcWHhUigDDC4cxcYkAerJlEhBYiqp5f59FIw+khlCMH3YsNA3YAJ70NvdXlwYoF88LgQXEWS720GZUHo8dZ6JrCLz4i9ZaSKDQJn9SO8irhVqywtCTKi+IE0FPz/w+ED/lWI3xGsQBe9PcQDaetZg0q4NdExMqluT5CPMRR/ZhGcwYA2hpyQf8KBqhZuulK2MdEYUYu+Igus64fvEakbAgAz29WlwAotV/eQlS1RNjOa0tBgJXHK3PGmow8wyilhnC8B0YQEoZbESBQAI9Z/y2tlyOtCGK8CwD22/NzXMUxSbk+J5BRS34ooTtj9aL/oyAXKUuXumAQ8tj0YqTF9OIE/gIsrllpbiS9vB1leO8S16sn/1qUJtL7xRXiUXpaP0yiFEA5QAUDYgArWUbZx+uh0/XlhbRXk5myBYDIEI4X6Ln0n9arGFwrGVju3R5xc+PM1HqK7pV3stdcS9lBEjXYSXzCpiYpmLhiMQsRY1wXL+pTL9eDCCsleXnYOv1RQFFw/K9vjtgXm8uK6L1enpVHGxwIVsjIGXBXQtKGRsmrW0rUd25vu247fFSFB/y+YgCjrd38PbqDqt/tBVxHG3KQBy/wuVP13aMbOoAPXT2bvadis35NbGiYu5wPSomIODshrdsjZaz2z6QBdvs2+F4M7RQ9PB4C6zBwRtn1QjMkftuH/X86IFSqzlrSbMQvitMtPf81W6R2FaES/di6LO/e+18QrUD8DOHn274KilK8f9ww7O0/zz2zxfLmb8AQKJoi2jlj9sAAAAASUVORK5CYII=" alt="" width={20} height={20} />Claude</span><span className="how">Connector, sign-in, tools in chat</span><span className="where">web and desktop</span></div>
          <div className="client"><span className="name"><img className="app-mark" src="data:image/png;base64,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" alt="" width={20} height={20} />ChatGPT</span><span className="how">Same URL, same wallets</span><span className="where">web and desktop</span></div>
          <div className="client"><span className="name"><img className="app-mark" src="data:image/png;base64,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" alt="" width={20} height={20} />Cursor</span><span className="how">Drop the URL into <span className="mono">mcp.json</span></span><span className="where">editor</span></div>
          <div className="client"><span className="name"><span className="app-mark app-mark--generic" aria-hidden="true"><svg width={11} height={11} viewBox="0 0 12 12" fill="none"><path d="M2.4 3.3 4.9 6 2.4 8.7M6.4 8.7h3.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" /></svg></span>Your own agent</span><span className="how">The same tools over HTTP</span><span className="where">HTTP</span></div>
        </div>
      </div>
    </section>
    <section className="closing" style={{borderTop: '1px solid var(--hairline)'}}>
      <div className="wrap">
        <h2>Point an agent at it, and watch it be careful.</h2>
        <p>
          One URL, one sign-in, your own two wallets. The prices and lists on this page are live. Buys on the public demo
          are mock and sign nothing, though the signing code underneath is the same. The first thing it shows you is what
          it won’t do.
        </p>
        <div className="actions">
          <Connect>Connect the MCP</Connect>
        </div>
      </div>
    </section>
  </main>
  <footer>
    <div className="wrap footer-inner">
      <span>Bailey buys tokenized stocks on Solana and Base. Base prices come from Coinbase, Solana prices from Coingecko.</span>
    </div>
  </footer>
</div>
  );
}
